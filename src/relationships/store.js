'use strict';
// VCF relationship authoring (T-050): create proposed relationships, promote to reviewed, retire, revise. Every change is audited.
//   createRelationship(spec, { root, now })            -> relationships/drafts/<id>.json   (status "proposed", or "draft")
//   updateDraft(id, patch, { by, root, now })          -> edit a working copy (draft <-> proposed only); reseals
//   promoteToReviewed(id, { reviewedBy, evidence?, context?, root, now })
//                                                      -> relationships/reviewed/<id>/<version>.json  (immutable, read-only); draft file removed
//   retireRelationship(id, { by, root, now })          -> writes version+1 with status "retired" next to the reviewed ones
//   reviseRelationship(id, { by, root, now })          -> new working copy (proposed, version+1) from the latest reviewed/retired version
//   readDraft / listDrafts / readReviewed / listVersions / latestVersion / readAudit / verifyReviewed
//   isReleasable(rel) / listReleasable({ root })       -> the gate T-053 uses: only a verified, latest-version `reviewed` relationship passes
// Rules: only the T-012 validator decides what "reviewed" means (reviewer, evidence, non-empty context, llm cannot self-review);
// a reviewed or retired file never changes (a change is a new, higher version, F-012); a draft or proposed relationship is never written
// to the reviewed folder by this API and can never be released (it fails isReleasable and listReleasable). Co-occurrence never creates one:
// there is no function here that infers a relationship.
// Audit: relationships/audit.jsonl, one JSON line per change, only ever appended (F-024). Hardening and the "cannot be edited through the API" proof are T-041.
// Self-test:  node src/relationships/store.js --selftest   (uses a temp folder, never the real relationships/)
const fs = require('fs');
const path = require('path');
const S = require('../forms/schema');
const R = require('./schema');

const REPO_ROOT = path.join(__dirname, '..', '..');

class RelationshipError extends Error {
  constructor(code, message, errors) { super(`${code}: ${message}`); this.name = 'RelationshipError'; this.code = code; if (errors) this.errors = errors; }
}

const okId = id => typeof id === 'string' && S.RE.slug.test(id);
const needId = id => { if (!okId(id)) throw new RelationshipError('bad-id', `relationship id must be a slug (lowercase letters, digits, hyphen): ${JSON.stringify(id)}`); };
const named = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 120;
const needName = (v, what) => { if (!named(v)) throw new RelationshipError('person-required', `${what} must name a person (1-120 characters)`); return v.trim(); };
const clone = x => JSON.parse(JSON.stringify(x));
const text = x => JSON.stringify(x, null, 2) + '\n';
const defaultNow = () => new Date().toISOString();

const draftsDir = root => path.join(root, 'relationships', 'drafts');
const draftFile = (root, id) => path.join(draftsDir(root), `${id}.json`);
const reviewedBase = root => path.join(root, 'relationships', 'reviewed');
const reviewedDir = (root, id) => path.join(reviewedBase(root), id);
const reviewedFile = (root, id, v) => path.join(reviewedDir(root, id), `${v}.json`);
const auditFile = root => path.join(root, 'relationships', 'audit.jsonl');

function readJson(file, code) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new RelationshipError(code, `cannot read ${path.basename(file)}: ${e.message}`); }
}
const validate = rel => R.validateRelationship(rel);
function sealChecked(rel) {
  const sealed = S.seal(rel);
  const v = validate(sealed);
  if (!v.ok) throw new RelationshipError('invalid-relationship', 'the relationship does not pass the contract', v.errors);
  return sealed;
}

// ---- audit (append-only) --------------------------------------------------------------------------------------------
function readAudit({ root = REPO_ROOT } = {}) {
  const f = auditFile(root);
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l, i) => {
    try { return JSON.parse(l); } catch (e) { throw new RelationshipError('audit-corrupt', `audit line ${i + 1} is not JSON`); }
  });
}
function audit(root, now, entry) {
  const seq = readAudit({ root }).length + 1;
  const line = { seq, at: now(), ...entry };
  fs.mkdirSync(path.dirname(auditFile(root)), { recursive: true });
  fs.appendFileSync(auditFile(root), JSON.stringify(line) + '\n');          // append only, never rewritten here
  return line;
}

// ---- reads ----------------------------------------------------------------------------------------------------------
function listVersions(id, { root = REPO_ROOT } = {}) {
  needId(id);
  const dir = reviewedDir(root, id);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => /^[1-9][0-9]*\.json$/.test(n)).map(n => parseInt(n, 10)).sort((a, b) => a - b);
}
const latestVersion = (id, opts) => { const l = listVersions(id, opts); return l.length ? l[l.length - 1] : null; };

function readDraft(id, { root = REPO_ROOT } = {}) {
  needId(id);
  const f = draftFile(root, id);
  if (!fs.existsSync(f)) throw new RelationshipError('draft-not-found', `no working copy for "${id}" in relationships/drafts/`);
  const rel = readJson(f, 'invalid-draft');
  const v = validate(rel);
  if (!v.ok || rel.id !== id || !['draft', 'proposed'].includes(rel.status)) throw new RelationshipError('invalid-draft', `relationships/drafts/${id}.json is not a valid draft or proposed relationship of "${id}"`, v.errors);
  return rel;
}
function listDrafts({ root = REPO_ROOT } = {}) {
  const dir = draftsDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => /\.json$/.test(n)).map(n => n.slice(0, -5)).sort();
}

function checkReviewedObject(rel, id, version) {
  const v = validate(rel);
  if (!v.ok) return { code: v.errors.some(e => e.code === 'checksum-mismatch') ? 'checksum-mismatch' : 'invalid-relationship', message: v.errors.map(e => `${e.path} ${e.code}`).join('; ') };
  if (!['reviewed', 'retired'].includes(rel.status)) return { code: 'not-reviewed', message: `status is "${rel.status}"; only reviewed or retired belong here` };
  if (rel.id !== id || rel.version !== version) return { code: 'name-mismatch', message: `file holds ${rel.id} v${rel.version}` };
  return null;
}
function readReviewed(id, version, { root = REPO_ROOT } = {}) {
  needId(id);
  if (!Number.isInteger(version) || version < 1) throw new RelationshipError('bad-version', 'version must be a whole number from 1');
  const f = reviewedFile(root, id, version);
  if (!fs.existsSync(f)) throw new RelationshipError('not-found', `${id} version ${version} is not reviewed`);
  const rel = readJson(f, 'corrupt');
  const bad = checkReviewedObject(rel, id, version);
  if (bad) throw new RelationshipError('corrupt', `relationships/reviewed/${id}/${version}.json failed verification (${bad.code}): ${bad.message}`);
  return rel;
}
function verifyReviewed({ root = REPO_ROOT } = {}) {
  const problems = [];
  const base = reviewedBase(root);
  if (!fs.existsSync(base)) return problems;
  for (const id of fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()) {
    for (const n of fs.readdirSync(path.join(base, id)).sort()) {
      const file = `relationships/reviewed/${id}/${n}`;
      const m = /^([1-9][0-9]*)\.json$/.exec(n);
      if (!okId(id) || !m) { problems.push({ file, code: 'stray-file', message: 'not <id>/<version>.json' }); continue; }
      let rel; try { rel = JSON.parse(fs.readFileSync(path.join(base, id, n), 'utf8')); } catch (e) { problems.push({ file, code: 'unreadable', message: e.message }); continue; }
      const bad = checkReviewedObject(rel, id, parseInt(m[1], 10));
      if (bad) problems.push({ file, ...bad });
    }
  }
  return problems;
}

// ---- release gate (used by T-053) -------------------------------------------------------------------------------------
// A relationship may be released only if it is `reviewed` and passes the full contract (reviewer, evidence, context, checksum).
function isReleasable(rel) {
  const reasons = [];
  if (!rel || typeof rel !== 'object') return { ok: false, reasons: ['not-object'] };
  if (rel.status !== 'reviewed') reasons.push(`status-${rel.status}`);
  const v = validate(rel);
  if (!v.ok) for (const e of v.errors) reasons.push(e.code);
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)] };
}
// The latest version of each id, if and only if it is verified and `reviewed`. Drafts and proposed never appear; a retired latest hides the id.
function listReleasable({ root = REPO_ROOT } = {}) {
  const out = [];
  const base = reviewedBase(root);
  if (!fs.existsSync(base)) return out;
  for (const id of fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()) {
    if (!okId(id)) continue;
    const v = latestVersion(id, { root });
    if (v === null) continue;
    let rel; try { rel = readReviewed(id, v, { root }); } catch (e) { continue; }
    if (isReleasable(rel).ok) out.push(rel);
  }
  return out;
}

// ---- writes ---------------------------------------------------------------------------------------------------------
function createRelationship(spec, { root = REPO_ROOT, now = defaultNow } = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new RelationshipError('bad-spec', 'spec must be an object');
  const allowed = ['id', 'version', 'status', 'origin', 'type', 'trigger', 'form', 'context', 'rationale', 'evidence', 'provenance', 'createdBy'];
  for (const k of Object.keys(spec)) if (!allowed.includes(k)) throw new RelationshipError('unknown-field', `"${k}" is not a creatable field (reviewedBy and checksum are never set here)`);
  needId(spec.id);
  const status = spec.status === undefined ? 'proposed' : spec.status;
  if (!['draft', 'proposed'].includes(status)) throw new RelationshipError('bad-initial-status', 'a new relationship starts as "proposed" or "draft"; review is a separate step');
  const createdBy = needName(spec.createdBy, 'createdBy');
  if (fs.existsSync(draftFile(root, spec.id))) throw new RelationshipError('draft-exists', `"${spec.id}" already has a working copy; use updateDraft`);
  const latest = latestVersion(spec.id, { root });
  const version = spec.version === undefined ? (latest === null ? 1 : latest + 1) : spec.version;
  if (latest !== null && !(Number.isInteger(version) && version > latest)) throw new RelationshipError('version-not-newer', `${spec.id} version ${version} is not higher than the latest reviewed version ${latest}; use reviseRelationship`);
  const rel = sealChecked({
    format: R.FORMATS.relationship, id: spec.id, version, status, origin: spec.origin === undefined ? 'human' : spec.origin, type: spec.type === undefined ? 'suggests-form' : spec.type,
    trigger: clone(spec.trigger), form: clone(spec.form), context: spec.context === undefined ? {} : clone(spec.context), rationale: spec.rationale,
    evidence: spec.evidence === undefined ? [] : clone(spec.evidence), provenance: clone(spec.provenance), createdBy
  });
  fs.mkdirSync(draftsDir(root), { recursive: true });
  try { fs.writeFileSync(draftFile(root, rel.id), text(rel), { flag: 'wx' }); }
  catch (e) { if (e.code === 'EEXIST') throw new RelationshipError('draft-exists', `"${rel.id}" already has a working copy`); throw e; }
  audit(root, now, { relationshipId: rel.id, version: rel.version, action: 'create', from: null, to: rel.status, by: createdBy, checksum: rel.checksum });
  return rel;
}

const EDITABLE = ['trigger', 'form', 'type', 'context', 'rationale', 'evidence', 'provenance', 'status'];
function updateDraft(id, patch, { by, root = REPO_ROOT, now = defaultNow } = {}) {
  const who = needName(by, 'by');
  const cur = readDraft(id, { root });
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new RelationshipError('bad-patch', 'patch must be an object');
  for (const k of Object.keys(patch)) if (!EDITABLE.includes(k)) throw new RelationshipError('field-not-editable', `"${k}" cannot be edited (id, version, origin, createdBy, reviewedBy and checksum are fixed)`);
  if ('status' in patch && !['draft', 'proposed'].includes(patch.status)) throw new RelationshipError('bad-status-change', 'a working copy moves only between "draft" and "proposed"; use promoteToReviewed to review it');
  const next = sealChecked({ ...clone(cur), ...clone(patch) });
  fs.writeFileSync(draftFile(root, id), text(next));
  audit(root, now, { relationshipId: id, version: next.version, action: 'update', from: cur.status, to: next.status, by: who, checksum: next.checksum });
  return next;
}

function promoteToReviewed(id, { reviewedBy, evidence, context, root = REPO_ROOT, now = defaultNow } = {}) {
  const who = needName(reviewedBy, 'reviewedBy');
  const cur = readDraft(id, { root });
  if (cur.status !== 'proposed') throw new RelationshipError('must-be-proposed', `only a proposed relationship can be reviewed (status is "${cur.status}")`);
  const target = reviewedFile(root, id, cur.version);
  if (fs.existsSync(target)) throw new RelationshipError('already-reviewed', `${id} version ${cur.version} is already reviewed and cannot change`);
  const latest = latestVersion(id, { root });
  if (latest !== null && cur.version <= latest) throw new RelationshipError('version-not-newer', `${id} version ${cur.version} is not higher than the latest reviewed version ${latest}`);
  const next = { ...clone(cur), status: 'reviewed', reviewedBy: who };
  if (evidence !== undefined) next.evidence = clone(evidence);
  if (context !== undefined) next.context = clone(context);
  const sealed = S.seal(next);
  const v = validate(sealed);                                    // reviewer, evidence, context and llm-self-review rules come from T-012
  if (!v.ok) throw new RelationshipError('not-reviewable', `cannot review "${id}": ${[...new Set(v.errors.map(e => e.code))].join(', ')}`, v.errors);
  fs.mkdirSync(reviewedDir(root, id), { recursive: true });
  try { fs.writeFileSync(target, text(sealed), { flag: 'wx', mode: 0o444 }); }
  catch (e) { if (e.code === 'EEXIST') throw new RelationshipError('already-reviewed', `${id} version ${cur.version} is already reviewed`); throw e; }
  fs.rmSync(draftFile(root, id));
  audit(root, now, { relationshipId: id, version: sealed.version, action: 'promote', from: 'proposed', to: 'reviewed', by: who, checksum: sealed.checksum });
  return sealed;
}

function retireRelationship(id, { by, root = REPO_ROOT, now = defaultNow } = {}) {
  const who = needName(by, 'by');
  needId(id);
  const latest = latestVersion(id, { root });
  if (latest === null) throw new RelationshipError('not-found', `"${id}" has no reviewed version to retire`);
  const cur = readReviewed(id, latest, { root });
  if (cur.status === 'retired') throw new RelationshipError('already-retired', `${id} is already retired (version ${latest})`);
  const next = sealChecked({ ...clone(cur), version: latest + 1, status: 'retired' });          // a change is a new version; v(latest) stays untouched
  const target = reviewedFile(root, id, next.version);
  try { fs.writeFileSync(target, text(next), { flag: 'wx', mode: 0o444 }); }
  catch (e) { if (e.code === 'EEXIST') throw new RelationshipError('already-retired', `${id} version ${next.version} exists`); throw e; }
  audit(root, now, { relationshipId: id, version: next.version, action: 'retire', from: 'reviewed', to: 'retired', by: who, checksum: next.checksum });
  return next;
}

function reviseRelationship(id, { by, root = REPO_ROOT, now = defaultNow } = {}) {
  const who = needName(by, 'by');
  needId(id);
  if (fs.existsSync(draftFile(root, id))) throw new RelationshipError('draft-exists', `"${id}" already has a working copy`);
  const latest = latestVersion(id, { root });
  if (latest === null) throw new RelationshipError('not-found', `"${id}" has no reviewed version to revise`);
  const cur = readReviewed(id, latest, { root });
  const copy = clone(cur); delete copy.reviewedBy;
  const next = sealChecked({ ...copy, version: latest + 1, status: 'proposed' });
  fs.mkdirSync(draftsDir(root), { recursive: true });
  fs.writeFileSync(draftFile(root, id), text(next), { flag: 'wx' });
  audit(root, now, { relationshipId: id, version: next.version, action: 'revise', from: cur.status, to: 'proposed', by: who, checksum: next.checksum });
  return next;
}

module.exports = { createRelationship, updateDraft, promoteToReviewed, retireRelationship, reviseRelationship, readDraft, listDrafts, readReviewed, listVersions, latestVersion, readAudit, verifyReviewed, isReleasable, listReleasable, RelationshipError };

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-rel-'));
  const opts = { root };
  let tick = 0;
  const now = () => `2026-12-07T00:00:${String(tick++).padStart(2, '0')}Z`;      // deterministic clock
  const o = { root, now };
  const throwsCode = (fn, code) => assert.throws(fn, e => e instanceof RelationshipError && e.code === code, `expected ${code}`);
  const sha = f => require('crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const SN = S.SYSTEMS.snomed;
  const spec = (id, extra = {}) => ({
    id, trigger: { anyOf: [`${SN}|386661006`] }, form: { id: 'body-temperature', version: 1 }, rationale: 'Example only (draft / synthetic).',
    provenance: { source: 'selftest (synthetic)' }, createdBy: 'author-a', ...extra
  });
  const ev = [{ type: 'other', ref: 'selftest only, not clinical evidence' }];
  const ctx = { setting: 'outpatient (synthetic)' };
  try {
    // 1. create: proposed by default, sealed, valid, in drafts, audited, spec not mutated, no reviewer
    const input = spec('fever-temp'); const snap = JSON.stringify(input);
    const p1 = createRelationship(input, o);
    assert.strictEqual(JSON.stringify(input), snap, 'spec never mutated');
    assert.strictEqual(p1.status, 'proposed'); assert.strictEqual(p1.version, 1); assert.strictEqual(p1.origin, 'human'); assert.ok(!('reviewedBy' in p1));
    assert.deepStrictEqual(validate(p1).errors, []); assert.deepStrictEqual(readDraft('fever-temp', opts), p1);
    assert.deepStrictEqual(listDrafts(opts), ['fever-temp']);
    assert.strictEqual(createRelationship(spec('dm-hba1c', { status: 'draft' }), o).status, 'draft');

    // 2. creation refusals
    throwsCode(() => createRelationship(spec('fever-temp'), o), 'draft-exists');
    for (const s of ['reviewed', 'retired', 'approved', null]) throwsCode(() => createRelationship(spec('x1', { status: s }), o), 'bad-initial-status');
    throwsCode(() => createRelationship(spec('x2', { reviewedBy: 'Dr A' }), o), 'unknown-field');
    throwsCode(() => createRelationship(spec('x2', { checksum: 'sha256:' + '0'.repeat(64) }), o), 'unknown-field');
    for (const id of ['../x', 'A', '', null, undefined, 5, 'a/b']) throwsCode(() => createRelationship(spec(id), o), 'bad-id');
    for (const by of [undefined, '', '   ', 5]) throwsCode(() => createRelationship(spec('x3', { createdBy: by }), o), 'person-required');
    throwsCode(() => createRelationship(spec('x4', { trigger: { anyOf: [] } }), o), 'invalid-relationship');
    throwsCode(() => createRelationship(spec('x4', { trigger: { anyOf: ['http://loinc.org|8310-5'], when: 'age > 5' } }), o), 'invalid-relationship');
    throwsCode(() => createRelationship(spec('x4', { origin: 'ai' }), o), 'invalid-relationship');
    throwsCode(() => createRelationship(null, o), 'bad-spec');
    assert.deepStrictEqual(listDrafts(opts), ['dm-hba1c', 'fever-temp'], 'refusals wrote nothing');

    // 3. a proposed relationship cannot be reviewed without reviewer, evidence and context, and cannot reach a release
    for (const r of [undefined, '', '   ', 5]) throwsCode(() => promoteToReviewed('fever-temp', { reviewedBy: r, evidence: ev, context: ctx, ...o }), 'person-required');
    throwsCode(() => promoteToReviewed('fever-temp', { reviewedBy: 'Dr Reviewer', context: ctx, ...o }), 'not-reviewable');               // no evidence
    throwsCode(() => promoteToReviewed('fever-temp', { reviewedBy: 'Dr Reviewer', evidence: ev, ...o }), 'not-reviewable');                // no context
    throwsCode(() => promoteToReviewed('fever-temp', { reviewedBy: 'Dr Reviewer', evidence: [], context: ctx, ...o }), 'not-reviewable');
    throwsCode(() => promoteToReviewed('fever-temp', { reviewedBy: 'Dr Reviewer', evidence: ev, context: {}, ...o }), 'not-reviewable');
    throwsCode(() => promoteToReviewed('dm-hba1c', { reviewedBy: 'Dr Reviewer', evidence: ev, context: ctx, ...o }), 'must-be-proposed');       // a draft must be proposed first
    throwsCode(() => promoteToReviewed('nothing', { reviewedBy: 'Dr Reviewer', evidence: ev, context: ctx, ...o }), 'draft-not-found');
    assert.deepStrictEqual(listVersions('fever-temp', opts), [], 'nothing reviewed yet');
    assert.deepStrictEqual(listReleasable(opts), [], 'proposed and draft relationships are not releasable');
    assert.strictEqual(isReleasable(p1).ok, false); assert.ok(isReleasable(p1).reasons.includes('status-proposed'));
    assert.strictEqual(isReleasable(readDraft('dm-hba1c', opts)).ok, false);
    assert.deepStrictEqual(readDraft('fever-temp', opts), p1, 'failed promotions left the working copy untouched');
    // even a hand-placed proposed file in the reviewed folder is flagged and never releasable
    fs.mkdirSync(reviewedDir(root, 'sneaky'), { recursive: true });
    fs.writeFileSync(reviewedFile(root, 'sneaky', 1), text(S.seal({ ...clone(p1), id: 'sneaky' })));
    assert.ok(verifyReviewed(opts).some(p => p.file === 'relationships/reviewed/sneaky/1.json' && p.code === 'not-reviewed'));
    assert.deepStrictEqual(listReleasable(opts), [], 'a proposed file placed by hand does not release');
    throwsCode(() => readReviewed('sneaky', 1, opts), 'corrupt');
    fs.rmSync(reviewedDir(root, 'sneaky'), { recursive: true });

    // 4. updateDraft: allowed fields only, reseals, audited; a draft goes to proposed; status cannot jump to reviewed
    const u1 = updateDraft('dm-hba1c', { status: 'proposed', rationale: 'Edited rationale (synthetic).' }, { by: 'author-a', ...o });
    assert.strictEqual(u1.status, 'proposed'); assert.strictEqual(u1.rationale, 'Edited rationale (synthetic).'); assert.strictEqual(u1.checksum, S.computeChecksum(u1));
    for (const k of ['id', 'version', 'origin', 'createdBy', 'reviewedBy', 'checksum', 'format']) throwsCode(() => updateDraft('dm-hba1c', { [k]: 'x' }, { by: 'a', ...o }), 'field-not-editable');
    for (const s of ['reviewed', 'retired', 'x']) throwsCode(() => updateDraft('dm-hba1c', { status: s }, { by: 'a', ...o }), 'bad-status-change');
    throwsCode(() => updateDraft('dm-hba1c', { trigger: { anyOf: [] } }, { by: 'a', ...o }), 'invalid-relationship');
    throwsCode(() => updateDraft('dm-hba1c', { rationale: 'x' }, { by: '', ...o }), 'person-required');
    throwsCode(() => updateDraft('dm-hba1c', null, { by: 'a', ...o }), 'bad-patch');
    assert.strictEqual(readDraft('dm-hba1c', opts).rationale, 'Edited rationale (synthetic).', 'refused updates changed nothing');
    updateDraft('fever-temp', { evidence: ev, context: ctx }, { by: 'author-a', ...o });                                                        // evidence/context can be added on the working copy

    // 5. promote: written once, read-only, status reviewed, reviewer recorded, draft removed, releasable
    const r1 = promoteToReviewed('fever-temp', { reviewedBy: ' Dr Reviewer ', ...o });
    assert.strictEqual(r1.status, 'reviewed'); assert.strictEqual(r1.reviewedBy, 'Dr Reviewer'); assert.deepStrictEqual(validate(r1).errors, []);
    assert.strictEqual(fs.statSync(reviewedFile(root, 'fever-temp', 1)).mode & 0o222, 0, 'reviewed file is read-only');
    assert.ok(!fs.existsSync(draftFile(root, 'fever-temp')), 'working copy removed on promotion');
    assert.deepStrictEqual(readReviewed('fever-temp', 1, opts), r1); assert.deepStrictEqual(listVersions('fever-temp', opts), [1]);
    assert.deepStrictEqual(listReleasable(opts).map(r => r.id), ['fever-temp']); assert.strictEqual(isReleasable(r1).ok, true);
    throwsCode(() => promoteToReviewed('fever-temp', { reviewedBy: 'Dr Reviewer', ...o }), 'draft-not-found');
    const hash1 = sha(reviewedFile(root, 'fever-temp', 1));

    // 6. evidence and context can be supplied at promotion time; an llm-origin relationship cannot be self-reviewed
    createRelationship(spec('bp-htn', { trigger: { anyOf: [`${SN}|38341003`] }, form: { id: 'blood-pressure' } }), o);
    assert.strictEqual(promoteToReviewed('bp-htn', { reviewedBy: 'Dr Reviewer', evidence: ev, context: ctx, ...o }).evidence.length, 1);
    createRelationship(spec('llm-rel', { origin: 'llm', createdBy: 'llm-drafter' }), o);
    throwsCode(() => promoteToReviewed('llm-rel', { reviewedBy: 'llm-drafter', evidence: ev, context: ctx, ...o }), 'not-reviewable');
    assert.ok(readDraft('llm-rel', opts) && listVersions('llm-rel', opts).length === 0);
    assert.strictEqual(promoteToReviewed('llm-rel', { reviewedBy: 'Dr Human', evidence: ev, context: ctx, ...o }).origin, 'llm');

    // 7. revise: new proposed version from the reviewed one; v1 untouched; the new version needs its own review; v1 stays releasable meanwhile
    const rv = reviseRelationship('fever-temp', { by: 'author-b', ...o });
    assert.strictEqual(rv.version, 2); assert.strictEqual(rv.status, 'proposed'); assert.ok(!('reviewedBy' in rv)); assert.strictEqual(sha(reviewedFile(root, 'fever-temp', 1)), hash1);
    throwsCode(() => reviseRelationship('fever-temp', { by: 'author-b', ...o }), 'draft-exists');
    throwsCode(() => createRelationship(spec('fever-temp'), o), 'draft-exists');
    assert.strictEqual(listReleasable(opts).find(r => r.id === 'fever-temp').version, 1, 'the reviewed v1 is still the released one while v2 is only proposed');
    updateDraft('fever-temp', { rationale: 'Second version (synthetic).' }, { by: 'author-b', ...o });
    const r2 = promoteToReviewed('fever-temp', { reviewedBy: 'Dr Reviewer', ...o });
    assert.strictEqual(r2.version, 2); assert.deepStrictEqual(listVersions('fever-temp', opts), [1, 2]); assert.strictEqual(sha(reviewedFile(root, 'fever-temp', 1)), hash1);
    assert.strictEqual(listReleasable(opts).find(r => r.id === 'fever-temp').version, 2);
    throwsCode(() => reviseRelationship('nothing', { by: 'a', ...o }), 'not-found');
    throwsCode(() => createRelationship(spec('fever-temp', { version: 2 }), o), 'version-not-newer');
    throwsCode(() => createRelationship(spec('fever-temp', { version: 1 }), o), 'version-not-newer');

    // 8. retire: writes a retired higher version, older versions untouched, retired never releasable, can be revived by revise + review
    const rt = retireRelationship('fever-temp', { by: 'Dr Reviewer', ...o });
    assert.strictEqual(rt.status, 'retired'); assert.strictEqual(rt.version, 3); assert.strictEqual(rt.reviewedBy, 'Dr Reviewer'); assert.deepStrictEqual(validate(rt).errors, []);
    assert.deepStrictEqual(listVersions('fever-temp', opts), [1, 2, 3]); assert.strictEqual(sha(reviewedFile(root, 'fever-temp', 1)), hash1);
    assert.ok(!listReleasable(opts).some(r => r.id === 'fever-temp'), 'a retired relationship is not releasable');
    assert.strictEqual(isReleasable(rt).ok, false);
    throwsCode(() => retireRelationship('fever-temp', { by: 'Dr Reviewer', ...o }), 'already-retired');
    throwsCode(() => retireRelationship('nothing', { by: 'Dr Reviewer', ...o }), 'not-found');
    throwsCode(() => retireRelationship('dm-hba1c', { by: 'Dr Reviewer', ...o }), 'not-found');            // a proposed relationship is not retired, it is edited
    throwsCode(() => retireRelationship('bp-htn', { by: '', ...o }), 'person-required');
    const back = reviseRelationship('fever-temp', { by: 'author-b', ...o });
    assert.strictEqual(back.version, 4); assert.strictEqual(back.status, 'proposed');
    assert.ok(!listReleasable(opts).some(r => r.id === 'fever-temp'), 'revived only after a new review');
    promoteToReviewed('fever-temp', { reviewedBy: 'Dr Reviewer', ...o });
    assert.ok(listReleasable(opts).some(r => r.id === 'fever-temp' && r.version === 4));

    // 9. every change is audited: ordered, sequential, complete, with from -> to, who, when
    const log = readAudit(opts);
    assert.deepStrictEqual(log.map(e => e.seq), log.map((_, i) => i + 1));
    assert.deepStrictEqual(log.map(e => e.at), [...log.map(e => e.at)].sort(), 'time order');
    const acts = id => log.filter(e => e.relationshipId === id).map(e => `${e.action}:${e.from}>${e.to}`);
    assert.deepStrictEqual(acts('fever-temp'), ['create:null>proposed', 'update:proposed>proposed', 'promote:proposed>reviewed', 'revise:reviewed>proposed', 'update:proposed>proposed', 'promote:proposed>reviewed', 'retire:reviewed>retired', 'revise:retired>proposed', 'promote:proposed>reviewed']);
    assert.deepStrictEqual(acts('dm-hba1c'), ['create:null>draft', 'update:draft>proposed']);
    assert.ok(log.every(e => named(e.by) && /^sha256:[0-9a-f]{64}$/.test(e.checksum) && Number.isInteger(e.version)));
    assert.strictEqual(log.filter(e => e.action === 'promote').length, 5);
    const before = log.length;
    try { updateDraft('dm-hba1c', { trigger: { anyOf: [] } }, { by: 'a', ...o }); } catch (e) { /* refused */ }
    assert.strictEqual(readAudit(opts).length, before, 'a refused change is not logged as a change');
    assert.deepStrictEqual(readAudit({ root: path.join(root, 'empty') }), []);

    // 10. tamper detection on reviewed files; a clean store verifies
    assert.deepStrictEqual(verifyReviewed(opts), []);
    const f = reviewedFile(root, 'bp-htn', 1); fs.chmodSync(f, 0o644);
    const t = JSON.parse(fs.readFileSync(f, 'utf8')); t.rationale = 'changed after review'; fs.writeFileSync(f, text(t));
    throwsCode(() => readReviewed('bp-htn', 1, opts), 'corrupt');
    assert.ok(verifyReviewed(opts).some(p => p.file === 'relationships/reviewed/bp-htn/1.json' && p.code === 'checksum-mismatch'));
    assert.ok(!listReleasable(opts).some(r => r.id === 'bp-htn'), 'a tampered relationship is not releasable');
    t.rationale = 'Example only (draft / synthetic).'; fs.writeFileSync(f, text(S.seal(t)));
    fs.writeFileSync(path.join(reviewedDir(root, 'bp-htn'), 'notes.txt'), 'x');
    assert.ok(verifyReviewed(opts).some(p => p.code === 'stray-file')); fs.rmSync(path.join(reviewedDir(root, 'bp-htn'), 'notes.txt'));
    for (const id of ['../x', 'A', '', null]) { throwsCode(() => readDraft(id, opts), 'bad-id'); throwsCode(() => listVersions(id, opts), 'bad-id'); }
    for (const v of [0, 1.5, '1', null]) throwsCode(() => readReviewed('bp-htn', v, opts), 'bad-version');
    throwsCode(() => readReviewed('bp-htn', 99, opts), 'not-found');
    fs.writeFileSync(draftFile(root, 'garbage'), '{ nope'); throwsCode(() => readDraft('garbage', opts), 'invalid-draft');
    fs.writeFileSync(draftFile(root, 'reviewed-in-drafts'), text(r1)); throwsCode(() => readDraft('reviewed-in-drafts', opts), 'invalid-draft');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }

  // 11. the real repo has no reviewed or releasable relationships yet (release happens in T-053 / T-111)
  assert.deepStrictEqual(verifyReviewed(), []);
  assert.deepStrictEqual(listReleasable(), []);
  console.log('relationship store selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

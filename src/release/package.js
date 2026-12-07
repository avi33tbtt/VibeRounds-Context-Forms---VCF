'use strict';
// VCF package release (T-053): forms and relationships released together as one immutable, checksummed vcf/package/1.
//   checkRelease(spec, { root })         -> { ok, blockers: [{ code, ref, message }], package? }   never throws for blockers; writes nothing
//   releasePackage(spec, { root })       -> the released package; throws ReleaseError (with .blockers) if anything blocks; writes released/packages/<id>/<version>.json
//   readPackage(id, version, { root })   -> the package, re-verified (contract, checksum, name, and every referenced file)
//   verifyPackages({ root })             -> [{ file, code, message }] problems found in released/packages (empty = clean)
//   listPackageVersions / latestPackageVersion
// spec: { id, version, forms: [{ id, version }], relationships: [{ id, version }] }. Versions are explicit; order in the spec does not matter (refs are sorted).
// Blockers (all are reported together, nothing is written if there is any):
//   form-not-released / form-corrupt                  a listed form has no verified released file
//   relationship-proposed / -draft                    the listed relationship is only a working copy (never releasable, T-050)
//   relationship-not-found / -corrupt / -retired      no verified reviewed file, or it is retired
//   relationship-not-releasable                       fails isReleasable (status or contract)
//   relationship-superseded                           a higher reviewed or retired version of that relationship exists
//   form-not-in-package / form-version-mismatch       the relationship's target form is not in this package, or its pinned version differs
//   invalid-package                                   the package itself fails vcf/package/1 (empty forms, duplicates, bad ids or versions)
// A released package never changes (a change is a new, higher package version, F-012); the file is written exclusively and read-only.
// Self-test:  node src/release/package.js --selftest   (uses a temp folder, never the real released/)
const fs = require('fs');
const path = require('path');
const S = require('../forms/schema');
const FS = require('../forms/store');
const RS = require('../relationships/store');

const REPO_ROOT = path.join(__dirname, '..', '..');
const AUDIT = require('../audit');

class ReleaseError extends Error {
  constructor(code, message, blockers) { super(`${code}: ${message}`); this.name = 'ReleaseError'; this.code = code; if (blockers) this.blockers = blockers; }
}

const okId = id => typeof id === 'string' && S.RE.slug.test(id);
const clone = x => JSON.parse(JSON.stringify(x));
const text = x => JSON.stringify(x, null, 2) + '\n';
const pkgDir = (root, id) => path.join(root, 'released', 'packages', id);
const pkgFile = (root, id, v) => path.join(pkgDir(root, id), `${v}.json`);
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const refOf = x => ({ id: x.id, version: x.version, checksum: x.checksum });

function listPackageVersions(id, { root = REPO_ROOT } = {}) {
  if (!okId(id)) throw new ReleaseError('bad-id', `package id must be a slug: ${JSON.stringify(id)}`);
  const dir = pkgDir(root, id);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => /^[1-9][0-9]*\.json$/.test(n)).map(n => parseInt(n, 10)).sort((a, b) => a - b);
}
const latestPackageVersion = (id, opts) => { const l = listPackageVersions(id, opts); return l.length ? l[l.length - 1] : null; };

// ---- the checks -----------------------------------------------------------------------------------------------------
function normaliseSpec(spec) {
  const blockers = [];
  const bad = (message, ref = '$') => blockers.push({ code: 'invalid-package', ref, message });
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) { bad('spec must be an object'); return { forms: [], relationships: [], blockers }; }
  for (const k of Object.keys(spec)) if (!['id', 'version', 'forms', 'relationships'].includes(k)) bad(`"${k}" is not a package spec field`, `$.${k}`);
  const refs = (list, what) => {
    if (list === undefined && what === 'relationships') return [];
    if (!Array.isArray(list)) { bad(`${what} must be a list of { id, version }`, `$.${what}`); return []; }
    return list.map((r, i) => {
      if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some(k => !['id', 'version'].includes(k))) { bad(`${what}[${i}] must be { id, version } only`, `$.${what}[${i}]`); return null; }
      return { id: r.id, version: r.version };
    }).filter(Boolean);
  };
  return { id: spec.id, version: spec.version, forms: refs(spec.forms, 'forms'), relationships: refs(spec.relationships, 'relationships'), blockers };
}

function checkForm(ref, root) {
  try { return { form: FS.readReleased(ref.id, ref.version, { root }) }; }
  catch (e) {
    if (!(e instanceof FS.StoreError)) throw e;
    if (e.code === 'not-found') return { blocker: { code: 'form-not-released', ref: `form ${ref.id} v${ref.version}`, message: `form "${ref.id}" version ${ref.version} is not released` } };
    if (e.code === 'corrupt') return { blocker: { code: 'form-corrupt', ref: `form ${ref.id} v${ref.version}`, message: e.message } };
    return { blocker: { code: 'invalid-package', ref: `form ${ref.id}`, message: e.message } };
  }
}

function workingCopyOf(ref, root) {
  try { const d = RS.readDraft(ref.id, { root }); return d.version === ref.version ? d : null; } catch (e) { return null; }
}
function checkRelationship(ref, root) {
  const tag = `relationship ${ref.id} v${ref.version}`;
  let rel;
  try { rel = RS.readReviewed(ref.id, ref.version, { root }); }
  catch (e) {
    if (!(e instanceof RS.RelationshipError)) throw e;
    if (e.code === 'corrupt') return { blocker: { code: 'relationship-corrupt', ref: tag, message: e.message } };
    if (e.code === 'not-found') {
      const w = okId(ref.id) ? workingCopyOf(ref, root) : null;
      if (w) return { blocker: { code: `relationship-${w.status}`, ref: tag, message: `relationship "${ref.id}" version ${ref.version} is only ${w.status}; only reviewed relationships can be released` } };
      return { blocker: { code: 'relationship-not-found', ref: tag, message: `relationship "${ref.id}" version ${ref.version} does not exist as a reviewed relationship` } };
    }
    return { blocker: { code: 'invalid-package', ref: `relationship ${ref.id}`, message: e.message } };
  }
  if (rel.status === 'retired') return { blocker: { code: 'relationship-retired', ref: tag, message: `relationship "${ref.id}" version ${ref.version} is retired` } };
  const g = RS.isReleasable(rel);
  if (!g.ok) return { blocker: { code: 'relationship-not-releasable', ref: tag, message: `fails the release gate: ${g.reasons.join(', ')}` } };
  const latest = RS.latestVersion(ref.id, { root });
  if (latest !== null && latest > ref.version) return { blocker: { code: 'relationship-superseded', ref: tag, message: `a newer version (${latest}) of relationship "${ref.id}" exists; release that one, or none if it is retired` } };
  return { rel };
}

function checkRelease(spec, { root = REPO_ROOT } = {}) {
  const n = normaliseSpec(spec);
  const blockers = [...n.blockers];
  const forms = [], rels = [], failedForms = new Set();
  for (const r of n.forms) {
    if (!okId(r.id) || !Number.isInteger(r.version) || r.version < 1) { blockers.push({ code: 'invalid-package', ref: `form ${JSON.stringify(r.id)}`, message: 'a form ref needs a slug id and a whole-number version from 1' }); continue; }
    const c = checkForm(r, root); if (c.blocker) { blockers.push(c.blocker); failedForms.add(r.id); } else forms.push(c.form);
  }
  for (const r of n.relationships) {
    if (!okId(r.id) || !Number.isInteger(r.version) || r.version < 1) { blockers.push({ code: 'invalid-package', ref: `relationship ${JSON.stringify(r.id)}`, message: 'a relationship ref needs a slug id and a whole-number version from 1' }); continue; }
    const c = checkRelationship(r, root); if (c.blocker) blockers.push(c.blocker); else rels.push(c.rel);
  }
  // every released relationship must point at a form that is in this package (and so is released)
  for (const rel of rels) {
    if (failedForms.has(rel.form.id)) continue;                  // already reported as a form blocker; do not report the same cause twice
    const inPkg = forms.find(f => f.id === rel.form.id);
    const tag = `relationship ${rel.id} v${rel.version}`;
    if (!inPkg) {
      let why = 'it is not listed in this package';
      if (okId(rel.form.id) && FS.latestVersion(rel.form.id, { root }) === null) why = 'it is not released';
      blockers.push({ code: 'form-not-in-package', ref: tag, message: `its form "${rel.form.id}" cannot ship: ${why}` });
    } else if ('version' in rel.form && inPkg.version !== rel.form.version) {
      blockers.push({ code: 'form-version-mismatch', ref: tag, message: `it pins form "${rel.form.id}" version ${rel.form.version} but the package has version ${inPkg.version}` });
    }
  }
  const pkg = S.seal({ format: S.FORMATS.package, id: n.id, version: n.version, status: 'released', forms: forms.map(refOf).sort(byId), relationships: rels.map(refOf).sort(byId) });
  const allResolved = forms.length === n.forms.length && rels.length === n.relationships.length;      // otherwise the shape errors are only echoes of the blockers above
  const v = allResolved ? S.validatePackage(pkg) : { ok: true, errors: [] };
  if (!v.ok) for (const e of v.errors) blockers.push({ code: 'invalid-package', ref: `package ${e.path}`, message: `${e.code}: ${e.message}` });
  if (blockers.length === 0 && okId(n.id)) {
    const latest = latestPackageVersion(n.id, { root });
    if (fs.existsSync(pkgFile(root, n.id, n.version))) blockers.push({ code: 'already-released', ref: `package ${n.id} v${n.version}`, message: `package ${n.id} version ${n.version} is already released and cannot change; create version ${n.version + 1}` });
    else if (latest !== null && n.version <= latest) blockers.push({ code: 'version-not-newer', ref: `package ${n.id} v${n.version}`, message: `version ${n.version} is not higher than the latest released version ${latest}` });
  }
  return blockers.length ? { ok: false, blockers } : { ok: true, blockers: [], package: pkg };
}

function releasePackage(spec, { root = REPO_ROOT, by = 'not stated' } = {}) {
  const r = checkRelease(spec, { root });
  if (!r.ok) throw new ReleaseError(r.blockers[0].code, `release blocked: ${[...new Set(r.blockers.map(b => b.code))].join(', ')}`, r.blockers);
  const pkg = r.package;
  fs.mkdirSync(pkgDir(root, pkg.id), { recursive: true });
  try { fs.writeFileSync(pkgFile(root, pkg.id, pkg.version), text(pkg), { flag: 'wx', mode: 0o444 }); }     // exclusive create: never overwrites
  catch (e) { if (e.code === 'EEXIST') throw new ReleaseError('already-released', `package ${pkg.id} version ${pkg.version} is already released`, [{ code: 'already-released', ref: `package ${pkg.id} v${pkg.version}`, message: 'already released' }]); throw e; }
  AUDIT.append(root, { kind: 'package', id: pkg.id, version: pkg.version, from: null, to: 'released', by });
  return pkg;
}

// ---- reads and verification -----------------------------------------------------------------------------------------
function checkPackageObject(pkg, id, version, root) {
  const v = S.validatePackage(pkg);
  if (!v.ok) return [{ code: v.errors.some(e => e.code === 'checksum-mismatch') ? 'checksum-mismatch' : 'invalid-package', message: v.errors.map(e => `${e.path} ${e.code}`).join('; ') }];
  if (pkg.status !== 'released') return [{ code: 'not-released', message: `status is "${pkg.status}"` }];
  if (pkg.id !== id || pkg.version !== version) return [{ code: 'name-mismatch', message: `file holds ${pkg.id} v${pkg.version}` }];
  const out = [];
  for (const r of pkg.forms) {
    try { const f = FS.readReleased(r.id, r.version, { root }); if (f.checksum !== r.checksum) out.push({ code: 'ref-checksum-mismatch', message: `form ${r.id} v${r.version} no longer matches the package` }); }
    catch (e) { out.push({ code: 'ref-missing', message: `form ${r.id} v${r.version}: ${e.message}` }); }
  }
  for (const r of pkg.relationships) {
    try { const x = RS.readReviewed(r.id, r.version, { root }); if (x.checksum !== r.checksum) out.push({ code: 'ref-checksum-mismatch', message: `relationship ${r.id} v${r.version} no longer matches the package` }); }
    catch (e) { out.push({ code: 'ref-missing', message: `relationship ${r.id} v${r.version}: ${e.message}` }); }
  }
  return out;
}
function readPackage(id, version, { root = REPO_ROOT } = {}) {
  if (!okId(id)) throw new ReleaseError('bad-id', `package id must be a slug: ${JSON.stringify(id)}`);
  if (!Number.isInteger(version) || version < 1) throw new ReleaseError('bad-version', 'version must be a whole number from 1');
  const f = pkgFile(root, id, version);
  if (!fs.existsSync(f)) throw new ReleaseError('not-found', `package ${id} version ${version} is not released`);
  let pkg; try { pkg = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new ReleaseError('corrupt', `cannot read ${id}/${version}.json: ${e.message}`); }
  const bad = checkPackageObject(pkg, id, version, root);
  if (bad.length) throw new ReleaseError('corrupt', `released/packages/${id}/${version}.json failed verification (${bad[0].code}): ${bad[0].message}`);
  return pkg;
}
function verifyPackages({ root = REPO_ROOT } = {}) {
  const problems = [];
  const base = path.join(root, 'released', 'packages');
  if (!fs.existsSync(base)) return problems;
  for (const id of fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()) {
    for (const n of fs.readdirSync(path.join(base, id)).sort()) {
      const file = `released/packages/${id}/${n}`;
      const m = /^([1-9][0-9]*)\.json$/.exec(n);
      if (!okId(id) || !m) { problems.push({ file, code: 'stray-file', message: 'not <id>/<version>.json' }); continue; }
      let pkg; try { pkg = JSON.parse(fs.readFileSync(path.join(base, id, n), 'utf8')); } catch (e) { problems.push({ file, code: 'unreadable', message: e.message }); continue; }
      for (const p of checkPackageObject(pkg, id, parseInt(m[1], 10), root)) problems.push({ file, ...p });
    }
  }
  return problems;
}

module.exports = { checkRelease, releasePackage, readPackage, verifyPackages, listPackageVersions, latestPackageVersion, ReleaseError };

// ---- self-test ------------------------------------------------------------------------------------------------------
function selftest() {
  const assert = require('assert');
  const os = require('os');
  const B = require('../forms/builder');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-pkg-'));
  const o = { root };
  let tick = 0; const now = () => `2026-12-07T00:00:${String(tick++).padStart(2, '0')}Z`;
  const ro = { root, now };
  const SN = S.SYSTEMS.snomed, LN = S.SYSTEMS.loinc;
  const sha = f => require('crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const codes = r => [...new Set(r.blockers.map(b => b.code))].sort();
  const blocked = (spec, expect) => {
    const r = checkRelease(spec, o);
    assert.strictEqual(r.ok, false, `expected a block: ${expect}`);
    assert.deepStrictEqual(codes(r), [].concat(expect).sort(), `blockers for ${JSON.stringify(spec)}`);
    assert.throws(() => releasePackage(spec, o), e => e instanceof ReleaseError && e.blockers.length === r.blockers.length && e.blockers.every(b => b.code && b.ref && b.message));
    return r;
  };
  const formSpec = (id, version = 1) => ({ id, title: id, version, createdBy: 'author-a', items: [{ linkId: 'v', text: 'Value', type: 'decimal', kind: 'lab', concept: `${LN}|4548-4`, unit: '%' }] });
  const publishForm = (id, version = 1) => { FS.saveDraft(B.buildForm(formSpec(id, version)), o); return FS.publishForm(id, { reviewedBy: 'Dr Reviewer', root }); };
  const ev = [{ type: 'other', ref: 'selftest only, not clinical evidence' }];
  const relSpec = (id, formId, extra = {}) => ({ id, trigger: { anyOf: [`${SN}|386661006`] }, form: { id: formId, version: 1 }, rationale: 'Example only (draft / synthetic).', provenance: { source: 'selftest (synthetic)' }, createdBy: 'author-a', evidence: ev, context: { setting: 'outpatient (synthetic)' }, ...extra });
  const reviewedRel = (id, formId, extra) => { RS.createRelationship(relSpec(id, formId, extra), ro); return RS.promoteToReviewed(id, { reviewedBy: 'Dr Reviewer', ...ro }); };
  try {
    const fA = publishForm('form-a'), fB = publishForm('form-b');
    FS.saveDraft(B.buildForm(formSpec('form-draft-only')), o);                       // exists only as a draft
    const rA = reviewedRel('rel-a', 'form-a'), rB = reviewedRel('rel-b', 'form-b');
    RS.createRelationship(relSpec('rel-proposed', 'form-a'), ro);                      // proposed only
    RS.createRelationship(relSpec('rel-draft', 'form-a', { status: 'draft' }), ro);   // draft only

    // 1. the happy path: released, sealed, read-only, refs sorted, order of the spec does not matter, spec never mutated
    const spec = { id: 'demo-pack', version: 1, forms: [{ id: 'form-b', version: 1 }, { id: 'form-a', version: 1 }], relationships: [{ id: 'rel-b', version: 1 }, { id: 'rel-a', version: 1 }] };
    const snap = JSON.stringify(spec);
    const dry = checkRelease(spec, o);
    assert.strictEqual(dry.ok, true); assert.deepStrictEqual(dry.blockers, []);
    assert.ok(!fs.existsSync(path.join(root, 'released', 'packages')), 'checkRelease writes nothing');
    const p1 = releasePackage(spec, o);
    assert.strictEqual(JSON.stringify(spec), snap, 'spec never mutated');
    assert.deepStrictEqual(S.validatePackage(p1).errors, []); assert.strictEqual(p1.status, 'released'); assert.strictEqual(p1.checksum, S.computeChecksum(p1));
    assert.deepStrictEqual(p1.forms, [refOf(fA), refOf(fB)]); assert.deepStrictEqual(p1.relationships, [refOf(rA), refOf(rB)]);
    assert.deepStrictEqual(dry.package, p1, 'the dry run is exactly what is released');
    const file = pkgFile(root, 'demo-pack', 1);
    assert.strictEqual(fs.statSync(file).mode & 0o222, 0, 'package file is read-only');
    assert.deepStrictEqual(readPackage('demo-pack', 1, o), p1); assert.deepStrictEqual(listPackageVersions('demo-pack', o), [1]); assert.strictEqual(latestPackageVersion('demo-pack', o), 1); assert.strictEqual(latestPackageVersion('none', o), null);
    assert.deepStrictEqual(verifyPackages(o), []);
    const h1 = sha(file);

    // 2. BLOCKER: a proposed relationship (and a draft one) blocks the release; nothing is written
    blocked({ id: 'p2', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-proposed', version: 1 }] }, 'relationship-proposed');
    blocked({ id: 'p2', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-draft', version: 1 }] }, 'relationship-draft');
    blocked({ id: 'p2', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-a', version: 1 }, { id: 'rel-proposed', version: 1 }] }, 'relationship-proposed');   // one bad ref blocks all
    assert.deepStrictEqual(listPackageVersions('p2', o), []);

    // 3. BLOCKER: a form that is not released blocks the release (draft only, unknown, or a version that is not released)
    blocked({ id: 'p3', version: 1, forms: [{ id: 'form-draft-only', version: 1 }], relationships: [] }, 'form-not-released');
    blocked({ id: 'p3', version: 1, forms: [{ id: 'form-a', version: 1 }, { id: 'no-such-form', version: 1 }], relationships: [] }, 'form-not-released');
    blocked({ id: 'p3', version: 1, forms: [{ id: 'form-a', version: 2 }], relationships: [] }, 'form-not-released');
    // a reviewed relationship whose form is not released cannot ship (the form is not in the package, and is not released)
    const rDraftForm = reviewedRel('rel-draft-form', 'form-draft-only');
    const r3 = blocked({ id: 'p3', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-draft-form', version: 1 }] }, 'form-not-in-package');
    assert.ok(/not released/.test(r3.blockers[0].message));
    assert.strictEqual(rDraftForm.status, 'reviewed');
    blocked({ id: 'p3', version: 1, forms: [{ id: 'form-draft-only', version: 1 }], relationships: [{ id: 'rel-draft-form', version: 1 }] }, 'form-not-released');

    // 4. relationship-to-form consistency
    const r4 = blocked({ id: 'p4', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-b', version: 1 }] }, 'form-not-in-package');
    assert.ok(/not listed/.test(r4.blockers[0].message));
    publishForm('form-a', 2);
    blocked({ id: 'p4', version: 1, forms: [{ id: 'form-a', version: 2 }], relationships: [{ id: 'rel-a', version: 1 }] }, 'form-version-mismatch');       // rel-a pins form-a v1
    const rUnpinned = reviewedRel('rel-unpinned', 'form-a', { form: { id: 'form-a' } });
    assert.strictEqual(checkRelease({ id: 'p4', version: 1, forms: [{ id: 'form-a', version: 2 }], relationships: [{ id: 'rel-unpinned', version: 1 }] }, o).ok, true, 'an unpinned relationship accepts any released version of its form');
    assert.ok(rUnpinned);

    // 5. relationship states: retired, superseded, not found, corrupt; a pending revision does not block the reviewed version
    reviewedRel('rel-old', 'form-a'); RS.retireRelationship('rel-old', { by: 'Dr Reviewer', ...ro });
    blocked({ id: 'p5', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-old', version: 1 }] }, 'relationship-superseded');       // v1 reviewed but v2 is retired
    blocked({ id: 'p5', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-old', version: 2 }] }, 'relationship-retired');
    blocked({ id: 'p5', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'nothing', version: 1 }] }, 'relationship-not-found');
    blocked({ id: 'p5', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-a', version: 7 }] }, 'relationship-not-found');
    reviewedRel('rel-v', 'form-a'); RS.reviseRelationship('rel-v', { by: 'author-b', ...ro }); RS.updateDraft('rel-v', { rationale: 'v2 rationale (synthetic).' }, { by: 'author-b', ...ro }); RS.promoteToReviewed('rel-v', { reviewedBy: 'Dr Reviewer', ...ro });
    blocked({ id: 'p5', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-v', version: 1 }] }, 'relationship-superseded');
    assert.strictEqual(checkRelease({ id: 'p5', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-v', version: 2 }] }, o).ok, true);
    reviewedRel('rel-pending', 'form-a'); RS.reviseRelationship('rel-pending', { by: 'author-b', ...ro });
    assert.strictEqual(checkRelease({ id: 'p5', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-pending', version: 1 }] }, o).ok, true, 'a proposed revision does not block the reviewed v1');
    reviewedRel('rel-tamper', 'form-a');
    const tf = path.join(root, 'relationships', 'reviewed', 'rel-tamper', '1.json'); fs.chmodSync(tf, 0o644);
    const tj = JSON.parse(fs.readFileSync(tf, 'utf8')); tj.rationale = 'changed'; fs.writeFileSync(tf, text(tj));
    blocked({ id: 'p5', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-tamper', version: 1 }] }, 'relationship-corrupt');

    // 6. several blockers are all reported together
    const multi = checkRelease({ id: 'p6', version: 1, forms: [{ id: 'form-draft-only', version: 1 }, { id: 'form-a', version: 1 }], relationships: [{ id: 'rel-proposed', version: 1 }, { id: 'rel-b', version: 1 }] }, o);
    assert.deepStrictEqual(codes(multi), ['form-not-in-package', 'form-not-released', 'relationship-proposed']);

    // 7. invalid packages
    const bad = (s, expect) => blocked(s, expect);
    bad({ id: 'p7', version: 1, forms: [], relationships: [] }, 'invalid-package');
    bad({ id: 'p7', version: 1, forms: [{ id: 'form-a', version: 1 }, { id: 'form-a', version: 2 }], relationships: [] }, 'invalid-package');
    bad({ id: 'P 7', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [] }, 'invalid-package');
    bad({ id: 'p7', version: 0, forms: [{ id: 'form-a', version: 1 }], relationships: [] }, 'invalid-package');
    bad({ id: 'p7', version: '1', forms: [{ id: 'form-a', version: 1 }], relationships: [] }, 'invalid-package');
    bad({ id: 'p7', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [], status: 'released' }, 'invalid-package');
    bad({ id: 'p7', version: 1, forms: [{ id: 'form-a', version: 1, checksum: 'x' }], relationships: [] }, 'invalid-package');
    bad({ id: 'p7', version: 1, forms: 'form-a', relationships: [] }, 'invalid-package');
    bad({ id: 'p7', version: 1, forms: [{ id: '../x', version: 1 }], relationships: [] }, 'invalid-package');
    bad({ id: 'p7', version: 1, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-a', version: 1 }, { id: 'rel-a', version: 1 }] }, ['invalid-package']);
    for (const s of [null, [], 'x', 5]) assert.strictEqual(checkRelease(s, o).ok, false);
    assert.strictEqual(checkRelease({ id: 'p7', version: 1, forms: [{ id: 'form-a', version: 1 }] }, o).ok, true, 'relationships may be omitted (empty)');
    assert.strictEqual(fs.existsSync(pkgDir(root, 'p7')), false);

    // 8. a package version is released once; a higher version succeeds; a lower or equal one is refused
    assert.throws(() => releasePackage(spec, o), e => e instanceof ReleaseError && e.code === 'already-released');
    assert.strictEqual(sha(file), h1, 'the released package is byte-identical after a second attempt');
    const spec2 = { ...clone(spec), version: 2, relationships: [{ id: 'rel-a', version: 1 }], forms: [{ id: 'form-a', version: 1 }, { id: 'form-b', version: 1 }] };
    const p2 = releasePackage(spec2, o);
    assert.strictEqual(p2.version, 2); assert.deepStrictEqual(listPackageVersions('demo-pack', o), [1, 2]); assert.strictEqual(sha(file), h1, 'v1 unchanged by v2');
    assert.throws(() => releasePackage(spec2, o), e => e instanceof ReleaseError && e.code === 'already-released');
    publishForm('form-c');
    const lowSpec = { id: 'demo-pack', version: 1, forms: [{ id: 'form-c', version: 1 }], relationships: [] };
    assert.strictEqual(checkRelease(lowSpec, o).blockers[0].code, 'already-released');
    releasePackage({ id: 'other-pack', version: 3, forms: [{ id: 'form-c', version: 1 }], relationships: [] }, o);
    blocked({ id: 'other-pack', version: 2, forms: [{ id: 'form-c', version: 1 }], relationships: [] }, 'version-not-newer');
    assert.deepStrictEqual(listPackageVersions('other-pack', o), [3]);

    // 9. a released package stays valid after later changes (relationship retired): it is a snapshot of immutable files
    RS.retireRelationship('rel-a', { by: 'Dr Reviewer', ...ro });
    assert.deepStrictEqual(readPackage('demo-pack', 1, o), p1); assert.deepStrictEqual(verifyPackages(o), []);
    blocked({ id: 'demo-pack', version: 3, forms: [{ id: 'form-a', version: 1 }], relationships: [{ id: 'rel-a', version: 1 }] }, 'relationship-superseded');

    // 10. tamper detection on the package and on what it references; bad reads
    fs.chmodSync(file, 0o644);
    const pj = JSON.parse(fs.readFileSync(file, 'utf8')); fs.writeFileSync(file, text({ ...pj, version: 1, forms: [pj.forms[0]] }));
    assert.throws(() => readPackage('demo-pack', 1, o), e => e instanceof ReleaseError && e.code === 'corrupt');
    assert.ok(verifyPackages(o).some(p => p.file === 'released/packages/demo-pack/1.json' && p.code === 'checksum-mismatch'));
    fs.writeFileSync(file, text(p1)); assert.deepStrictEqual(verifyPackages(o), []);
    const ff = path.join(root, 'released', 'forms', 'form-b', '1.json'); fs.chmodSync(ff, 0o644);
    const fOriginal = fs.readFileSync(ff, 'utf8');
    const fj = JSON.parse(fOriginal); fj.title = 'changed after release'; fs.writeFileSync(ff, text(fj));
    assert.ok(verifyPackages(o).some(p => p.file.includes('demo-pack/1.json') && p.code === 'ref-missing'), 'a tampered form is caught through the package');
    fs.writeFileSync(ff, fOriginal);
    assert.deepStrictEqual(verifyPackages(o), [], 'restored');
    fs.writeFileSync(path.join(pkgDir(root, 'demo-pack'), 'notes.txt'), 'x'); assert.ok(verifyPackages(o).some(p => p.code === 'stray-file')); fs.rmSync(path.join(pkgDir(root, 'demo-pack'), 'notes.txt'));
    fs.copyFileSync(file, pkgFile(root, 'demo-pack', 9)); assert.ok(verifyPackages(o).some(p => p.file.endsWith('/9.json') && p.code === 'name-mismatch')); fs.rmSync(pkgFile(root, 'demo-pack', 9));
    for (const id of ['../x', 'A', '', null]) assert.throws(() => readPackage(id, 1, o), e => e instanceof ReleaseError && e.code === 'bad-id');
    for (const v of [0, 1.5, '1', null]) assert.throws(() => readPackage('demo-pack', v, o), e => e instanceof ReleaseError && e.code === 'bad-version');
    assert.throws(() => readPackage('demo-pack', 99, o), e => e instanceof ReleaseError && e.code === 'not-found');
    assert.deepStrictEqual(verifyPackages({ root: path.join(root, 'empty') }), []);
    for (const id of fs.readdirSync(path.join(root, 'released', 'packages'))) assert.ok(fs.readdirSync(pkgDir(root, id)).every(n => /^[1-9][0-9]*\.json$/.test(n)), 'no stray files');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }

  // 11. the real repo has no released packages yet (the first one is T-111)
  assert.deepStrictEqual(verifyPackages(), []);
  console.log('package release selftest: ok');
}
if (require.main === module && process.argv.includes('--selftest')) selftest();

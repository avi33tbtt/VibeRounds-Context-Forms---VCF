#!/usr/bin/env node
'use strict';
// Form versioning (T-033): a released form never changes; editing it starts a new draft with the next version number.
//   newVersion(id, { root })  -> writes forms/drafts/<id>.json as latest released + 1; refuses to replace a draft that is already newer
//   diffForms(a, b)           -> { title: {from,to}|null, added: [linkId], removed: [linkId], changed: [{ linkId, fields }] }   (item order alone is not reported)
//   summarize(diff)           -> plain lines
//   node src/forms/versions.js new ID [--root DIR]
//   node src/forms/versions.js diff ID FROM TO [--root DIR]      (released versions; TO may be "draft")
// Self-test:  node src/forms/versions.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('./schema');
const FS = require('./store');

const ROOT = path.join(__dirname, '..', '..');
const FIELDS = ['text', 'type', 'required', 'code', 'extension', 'answerOption', 'enableWhen', 'enableBehavior'];
const draftPath = (root, id) => path.join(root, 'forms', 'drafts', `${id}.json`);

function readDraft(id, root) {
  try { return JSON.parse(fs.readFileSync(draftPath(root, id), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function newVersion(id, { root = ROOT } = {}) {
  const versions = FS.listVersions(id, { root });
  if (!versions.length) throw new FS.StoreError('not-released', `"${id}" has no released version; edit its draft instead`);
  const latest = versions[versions.length - 1];
  const draft = readDraft(id, root);
  if (draft && draft.version > latest) throw new FS.StoreError('draft-exists', `"${id}" already has a draft of version ${draft.version}`);
  const next = FS.readReleased(id, latest, { root });
  next.version = latest + 1;
  next.status = 'draft';
  delete next.reviewedBy;
  next.questionnaire.status = 'draft';
  next.questionnaire.version = String(next.version);
  return FS.saveDraft(S.seal(next), { root });
}

function itemsOf(form) {
  const out = new Map();
  const walk = (list, parent) => (list || []).forEach(it => { out.set(it.linkId, { it, parent }); walk(it.item, it.linkId); });
  walk(form.questionnaire.item, null);
  return out;
}

function diffForms(a, b) {
  const x = itemsOf(a), y = itemsOf(b);
  const changed = [];
  for (const [linkId, was] of x) {
    const now = y.get(linkId);
    if (!now) continue;
    const fields = FIELDS.filter(f => JSON.stringify(was.it[f]) !== JSON.stringify(now.it[f]));
    if (was.parent !== now.parent) fields.push('group');
    if (fields.length) changed.push({ linkId, fields });
  }
  return {
    title: a.title === b.title ? null : { from: a.title, to: b.title },
    added: [...y.keys()].filter(k => !x.has(k)),
    removed: [...x.keys()].filter(k => !y.has(k)),
    changed
  };
}

function summarize(d) {
  const lines = [];
  if (d.title) lines.push(`title: "${d.title.from}" -> "${d.title.to}"`);
  d.added.forEach(k => lines.push(`added item ${k}`));
  d.removed.forEach(k => lines.push(`removed item ${k}`));
  d.changed.forEach(c => lines.push(`changed item ${c.linkId}: ${c.fields.join(', ')}`));
  return lines.length ? lines : ['no change to title or items'];
}

function selftest() {
  const assert = require('assert');
  const B = require('./builder');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-versions-'));
  const item = (linkId, extra = {}) => ({ linkId, text: linkId, type: 'decimal', kind: 'lab', concept: `${S.SYSTEMS.loinc}|4548-4`, unit: '%', ...extra });
  const spec = (version, items, title = 'T') => ({ id: 'demo', title, version, createdBy: 'author', items });
  try {
    assert.throws(() => newVersion('demo', { root }), { code: 'not-released' });
    const v1 = B.buildForm(spec(1, [item('a'), item('b')]));
    FS.saveDraft(v1, { root });
    FS.publishForm('demo', { reviewedBy: 'Reviewer', root });
    const released = fs.readFileSync(path.join(root, 'released', 'forms', 'demo', '1.json'), 'utf8');

    const d = newVersion('demo', { root });   // the stale version 1 draft is replaced
    assert.deepStrictEqual([d.version, d.status, d.questionnaire.version, d.questionnaire.status, 'reviewedBy' in d], [2, 'draft', '2', 'draft', false]);
    assert.deepStrictEqual(diffForms(v1, d), { title: null, added: [], removed: [], changed: [] });
    assert.throws(() => newVersion('demo', { root }), { code: 'draft-exists' });
    assert.strictEqual(fs.readFileSync(path.join(root, 'released', 'forms', 'demo', '1.json'), 'utf8'), released, 'the released file is unchanged');

    const v2 = B.buildForm(spec(2, [item('a', { required: true, text: 'A' }), item('c')], 'T2'));
    const diff = diffForms(v1, v2);
    assert.deepStrictEqual(diff, { title: { from: 'T', to: 'T2' }, added: ['c'], removed: ['b'], changed: [{ linkId: 'a', fields: ['text', 'required'] }] });
    assert.deepStrictEqual(summarize(diff), ['title: "T" -> "T2"', 'added item c', 'removed item b', 'changed item a: text, required']);
    assert.deepStrictEqual(summarize(diffForms(v1, v1)), ['no change to title or items']);
    const grouped = B.buildForm(spec(2, [{ type: 'group', linkId: 'g', text: 'G', items: [item('a')] }, item('b')]));
    assert.deepStrictEqual(diffForms(v1, grouped).changed, [{ linkId: 'a', fields: ['group'] }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log('versions selftest OK');
}

module.exports = { newVersion, diffForms, summarize };
if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) selftest();
  else {
    try {
      const at = argv.indexOf('--root');
      const root = at >= 0 ? path.resolve(argv.splice(at, 2)[1]) : ROOT;
      const [cmd, id, from, to] = argv;
      if (cmd === 'new' && id) {
        const f = newVersion(id, { root });
        console.log(`Draft ${f.id} version ${f.version} written to forms/drafts/${f.id}.json`);
      } else if (cmd === 'diff' && id && from && to) {
        const a = FS.readReleased(id, Number(from), { root });
        const b = to === 'draft' ? readDraft(id, root) : FS.readReleased(id, Number(to), { root });
        if (!b) throw new Error(`no draft for "${id}"`);
        console.log(summarize(diffForms(a, b)).join('\n'));
      } else throw new Error('usage: node src/forms/versions.js new ID | diff ID FROM TO|draft  [--root DIR]');
    } catch (e) { console.error(`error: ${e.message}`); process.exit(1); }
  }
}

#!/usr/bin/env node
'use strict';
// VCF relationship graph queries (T-051). Read-only: nothing here writes, infers or changes a relationship.
//   loadGraph({ root })                  -> { relationships, formIds, problems }
//   formsForConcept(graph, conceptId)    -> forms that a trigger concept points to
//   conceptsForForm(graph, formId)       -> trigger concepts that point to a form
//   formsWithoutReviewed(graph)          -> form ids with no reviewed relationship
//   conceptsWithSeveralForms(graph)      -> trigger concepts that point to two or more forms
//   duplicatesAndConflicts(graph)        -> pairs of different relationship ids with the same form, type and a shared trigger
// What is counted (F-052): per id, the working copy (draft or proposed) and the latest file in reviewed/; a retired latest version
// is left out. Every row carries the status, so a proposed link is never shown as reviewed. A file that cannot be read or fails
// verification is listed in `problems`, not silently dropped.
// Command line:  node src/relationships/queries.js report | forms-for CONCEPT | concepts-for FORM   [--root DIR]
// Self-test:     node src/relationships/queries.js --selftest   (uses a temp folder, never the real relationships/)
const fs = require('fs');
const os = require('os');
const path = require('path');
const RS = require('./store');

const REPO_ROOT = path.join(__dirname, '..', '..');
const USAGE = 'usage: node src/relationships/queries.js report | forms-for CONCEPT | concepts-for FORM  [--root DIR]';

const entries = dir => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []);
const dirNames = dir => entries(dir).filter(d => d.isDirectory()).map(d => d.name);
const jsonNames = dir => entries(dir).filter(d => d.isFile() && d.name.endsWith('.json')).map(d => d.name.slice(0, -5));
const uniq = list => [...new Set(list)].sort();
const key = r => `${r.id}@${r.version}:${r.status}`;
const byKey = (a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

function loadGraph({ root = REPO_ROOT } = {}) {
  const relationships = [], problems = [];
  const attempt = (id, fn) => { try { fn(); } catch (e) { problems.push({ id, code: e.code || 'unreadable', message: e.message }); } };
  for (const id of RS.listDrafts({ root })) attempt(id, () => relationships.push(RS.readDraft(id, { root })));
  for (const id of uniq(dirNames(path.join(root, 'relationships', 'reviewed')))) attempt(id, () => {
    const v = RS.latestVersion(id, { root });
    if (v === null) return;
    const rel = RS.readReviewed(id, v, { root });
    if (rel.status === 'reviewed') relationships.push(rel);
  });
  const formIds = uniq([...jsonNames(path.join(root, 'forms', 'drafts')), ...dirNames(path.join(root, 'released', 'forms'))]);
  return { relationships: relationships.sort(byKey), formIds, problems };
}

const link = r => ({ relationshipId: r.id, relationshipVersion: r.version, status: r.status, type: r.type });

// rows grouped under one field, in a stable order
function group(pairs, field) {
  const map = new Map();
  for (const [k, l] of pairs) { if (!map.has(k)) map.set(k, []); map.get(k).push(l); }
  return [...map.keys()].sort().map(k => ({ [field]: k, relationships: map.get(k) }));
}

const formsForConcept = (graph, conceptId) =>
  group(graph.relationships.filter(r => r.trigger.anyOf.includes(conceptId)).map(r => [r.form.id, link(r)]), 'formId');

const conceptsForForm = (graph, formId) =>
  group(graph.relationships.filter(r => r.form.id === formId).flatMap(r => r.trigger.anyOf.map(c => [c, link(r)])), 'concept');

function formsWithoutReviewed(graph) {
  const covered = new Set(graph.relationships.filter(r => r.status === 'reviewed').map(r => r.form.id));
  return graph.formIds.filter(id => !covered.has(id));
}

function conceptsWithSeveralForms(graph) {
  return uniq(graph.relationships.flatMap(r => r.trigger.anyOf))
    .map(concept => ({ concept, forms: formsForConcept(graph, concept) }))
    .filter(x => x.forms.length > 1);
}

// Text that is equal for conditions that differ only in key order or in the order of all/any lists.
function stable(x) {
  if (Array.isArray(x)) return `[${x.map(stable).sort().join(',')}]`;
  if (x && typeof x === 'object') return `{${Object.keys(x).sort().map(k => `${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}`;
  return JSON.stringify(x === undefined ? null : x);
}

// "duplicate": same condition and same pinned form version. "conflict": one of those differs (listed in `differs`).
function duplicatesAndConflicts(graph) {
  const out = [], rels = graph.relationships;
  for (let i = 0; i < rels.length; i++) for (let j = i + 1; j < rels.length; j++) {
    const a = rels[i], b = rels[j];
    if (a.id === b.id || a.form.id !== b.form.id || a.type !== b.type) continue;
    const shared = uniq(a.trigger.anyOf.filter(c => b.trigger.anyOf.includes(c)));
    if (!shared.length) continue;
    const differs = [];
    if (stable(a.trigger.when) !== stable(b.trigger.when)) differs.push('when');
    if (a.form.version !== b.form.version) differs.push('form-version');
    out.push({ kind: differs.length ? 'conflict' : 'duplicate', formId: a.form.id, concepts: shared, relationships: [link(a), link(b)], differs });
  }
  return out;
}

function report(graph) {
  return { formsWithoutReviewed: formsWithoutReviewed(graph), conceptsWithSeveralForms: conceptsWithSeveralForms(graph),
    duplicatesAndConflicts: duplicatesAndConflicts(graph), problems: graph.problems };
}

function run(argv) {
  const args = argv.slice(), at = args.indexOf('--root');
  let root = REPO_ROOT;
  if (at >= 0) {
    if (at + 1 >= args.length) throw new Error('--root needs a value');
    root = path.resolve(args[at + 1]); args.splice(at, 2);
  }
  const [cmd, value, ...rest] = args;
  if (rest.length) throw new Error('too many arguments');
  if (cmd === 'report' && value === undefined) return report(loadGraph({ root }));
  if (cmd === 'forms-for' && value) { const g = loadGraph({ root }); return { forms: formsForConcept(g, value), problems: g.problems }; }
  if (cmd === 'concepts-for' && value) { const g = loadGraph({ root }); return { concepts: conceptsForForm(g, value), problems: g.problems }; }
  throw new Error('unknown command');
}

function selftest() {
  const assert = require('assert');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-queries-'));
  const SCT = 'http://snomed.info/sct', FEVER = `${SCT}|386661006`, DM2 = `${SCT}|44054006`, HTN = `${SCT}|38341003`;
  const make = (id, concepts, formId, extra = {}) => RS.createRelationship({ id, trigger: { anyOf: concepts, ...(extra.when ? { when: extra.when } : {}) },
    form: { id: formId, version: extra.formVersion || 1 }, rationale: 'Selftest only (synthetic).', provenance: { source: 'selftest' }, createdBy: 'author' }, { root });
  const review = id => RS.promoteToReviewed(id, { root, reviewedBy: 'Test Reviewer', evidence: [{ type: 'other', ref: 'selftest only' }], context: { setting: 'synthetic' } });
  const w1 = { op: 'form-completed', formId: 'body-temperature', withinDays: 1 }, w2 = { op: 'age', minYears: 18 };
  try {
    assert.deepStrictEqual(report(loadGraph({ root })), { formsWithoutReviewed: [], conceptsWithSeveralForms: [], duplicatesAndConflicts: [], problems: [] });
    fs.mkdirSync(path.join(root, 'forms', 'drafts'), { recursive: true });
    for (const id of ['blood-pressure', 'body-temperature', 'hba1c']) fs.writeFileSync(path.join(root, 'forms', 'drafts', `${id}.json`), '{}');

    make('fever-temperature', [FEVER], 'body-temperature', { when: { all: [w1, w2] } });
    make('fever-temperature-copy', [FEVER], 'body-temperature', { when: { all: [w2, w1] } });
    make('fever-bp', [FEVER], 'blood-pressure');
    make('dm2-hba1c', [DM2, HTN], 'hba1c');
    review('dm2-hba1c');
    let g = loadGraph({ root });

    assert.deepStrictEqual(formsForConcept(g, FEVER).map(x => [x.formId, x.relationships.length]), [['blood-pressure', 1], ['body-temperature', 2]]);
    assert.deepStrictEqual(formsForConcept(g, `${SCT}|1`), []);
    assert.deepStrictEqual(conceptsForForm(g, 'hba1c').map(x => x.concept), [HTN, DM2].sort());
    assert.deepStrictEqual(conceptsForForm(g, 'no-such-form'), []);
    assert.deepStrictEqual(formsWithoutReviewed(g), ['blood-pressure', 'body-temperature'], 'proposed does not count as reviewed');
    assert.deepStrictEqual(conceptsWithSeveralForms(g).map(x => x.concept), [FEVER]);
    assert.deepStrictEqual(duplicatesAndConflicts(g).map(x => [x.kind, x.formId, x.differs]), [['duplicate', 'body-temperature', []]], 'list order does not matter');

    make('fever-temperature-other', [FEVER], 'body-temperature', { formVersion: 2 });
    const conflicts = duplicatesAndConflicts(loadGraph({ root })).filter(x => x.kind === 'conflict');
    assert.deepStrictEqual(conflicts.map(x => x.differs), [['when', 'form-version'], ['when', 'form-version']]);

    // a working copy that revises a reviewed relationship is not a duplicate of itself
    RS.reviseRelationship('dm2-hba1c', { by: 'author', root });
    g = loadGraph({ root });
    assert.deepStrictEqual(conceptsForForm(g, 'hba1c')[0].relationships.map(r => r.status).sort(), ['proposed', 'reviewed']);
    assert.ok(!duplicatesAndConflicts(g).some(x => x.formId === 'hba1c'));

    // retired: the reviewed link no longer counts
    RS.retireRelationship('dm2-hba1c', { by: 'author', root });
    assert.ok(formsWithoutReviewed(loadGraph({ root })).includes('hba1c'));

    fs.writeFileSync(path.join(root, 'relationships', 'drafts', 'broken.json'), 'not json');
    g = loadGraph({ root });
    assert.deepStrictEqual(g.problems.map(p => p.id), ['broken']);

    assert.deepStrictEqual(run(['forms-for', FEVER, '--root', root]).forms.map(x => x.formId), ['blood-pressure', 'body-temperature']);
    assert.ok(Array.isArray(run(['report', '--root', root]).formsWithoutReviewed));
    for (const bad of [[], ['forms-for'], ['bogus'], ['report', 'x'], ['report', '--root']]) assert.throws(() => run(bad), Error, JSON.stringify(bad));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log('queries selftest OK');
}

module.exports = { loadGraph, formsForConcept, conceptsForForm, formsWithoutReviewed, conceptsWithSeveralForms, duplicatesAndConflicts, report };
if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest();
  else {
    try { console.log(JSON.stringify(run(process.argv.slice(2)), null, 2)); }
    catch (e) { console.error(`error: ${e.message}\n${USAGE}`); process.exit(1); }
  }
}

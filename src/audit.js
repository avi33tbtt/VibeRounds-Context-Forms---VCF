#!/usr/bin/env node
'use strict';
// Append-only audit log for forms and packages (T-041, F-051): who, when, from -> to. One JSON line per change in forms/audit.jsonl.
// Relationships keep their own log (relationships/audit.jsonl, F-024). This module only appends and reads: it has no edit or remove function.
// It is append-only through this API, not tamper-proof: anyone with file access can still change the file (git history is the check).
//   append(root, { kind, id, version, from, to, by }, { now? }) -> the written line (seq and at added here)
//   read(root) -> [line]
// Self-test:  node src/audit.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');

const fileOf = root => path.join(root, 'forms', 'audit.jsonl');
const defaultNow = () => new Date().toISOString();

function read(root) {
  let text;
  try { text = fs.readFileSync(fileOf(root), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return text.split('\n').filter(Boolean).map((l, i) => {
    try { return JSON.parse(l); } catch (e) { throw new Error(`audit line ${i + 1} is not JSON`); }
  });
}

function append(root, { kind, id, version, from, to, by }, { now = defaultNow } = {}) {
  const line = { seq: read(root).length + 1, at: now(), kind, id, version, from, to, by };   // fixed keys: a caller cannot set seq or at
  fs.mkdirSync(path.dirname(fileOf(root)), { recursive: true });
  fs.appendFileSync(fileOf(root), JSON.stringify(line) + '\n');
  return line;
}

function selftest() {
  const assert = require('assert');
  const B = require('./forms/builder');
  const FS = require('./forms/store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-audit-'));
  try {
    assert.deepStrictEqual(Object.keys(module.exports).sort(), ['append', 'read'], 'no way to edit or remove through this module');
    assert.deepStrictEqual(read(root), []);
    const form = B.buildForm({ id: 'demo', title: 'D', createdBy: 'author', items: [{ linkId: 'v', text: 'V', type: 'decimal', kind: 'lab', concept: 'http://loinc.org|4548-4', unit: '%' }] });
    FS.saveDraft(form, { root });
    FS.saveDraft(form, { root });   // saving the same draft again is not a status change
    const first = fs.readFileSync(fileOf(root), 'utf8');
    FS.publishForm('demo', { reviewedBy: 'Reviewer', root });
    assert.ok(fs.readFileSync(fileOf(root), 'utf8').startsWith(first), 'earlier lines are untouched');
    assert.deepStrictEqual(read(root).map(l => [l.seq, l.kind, l.id, l.version, l.from, l.to, l.by]), [[1, 'form', 'demo', 1, null, 'draft', 'author'], [2, 'form', 'demo', 1, 'draft', 'released', 'Reviewer']]);
    assert.ok(read(root).every(l => !Number.isNaN(Date.parse(l.at))));
    assert.throws(() => FS.publishForm('demo', { reviewedBy: 'Reviewer', root }), { code: 'already-released' });
    assert.strictEqual(read(root).length, 2, 'a refused change logs nothing');
    const forged = append(root, { kind: 'form', id: 'x', version: 1, from: null, to: 'draft', by: 'a', seq: 1, at: 'then' });
    assert.strictEqual(forged.seq, 3); assert.notStrictEqual(forged.at, 'then');
    for (const m of [FS, require('./relationships/store')]) assert.ok(!Object.keys(m).some(k => /(edit|delete|remove|clear|write)\w*audit/i.test(k)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log('audit selftest OK');
}

module.exports = { append, read };
if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest();
  else console.log('usage: node src/audit.js --selftest');
}

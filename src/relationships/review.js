#!/usr/bin/env node
'use strict';
// Command-line review of one proposed relationship (T-052b, F-050). A person runs this; the HTTP API has no review route (F-033).
//   node src/relationships/review.js ID                      show the proposed relationship (writes nothing)
//   node src/relationships/review.js ID --reviewer NAME [--evidence TYPE=REF]... [--setting TEXT] [--root DIR] --confirm
// --evidence and --setting replace what the relationship has; without them it keeps its own. The T-012 rules decide whether it can be reviewed.
// Self-test:  node src/relationships/review.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');
const RS = require('./store');

const USAGE = 'usage: node src/relationships/review.js ID [--reviewer NAME] [--evidence TYPE=REF]... [--setting TEXT] [--root DIR] [--confirm]';

function parseArgs(argv) {
  const out = { evidence: [], confirm: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], val = () => { if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--reviewer') out.reviewer = val();
    else if (a === '--setting') out.setting = val();
    else if (a === '--root') out.root = path.resolve(val());
    else if (a === '--confirm') out.confirm = true;
    else if (a === '--evidence') {
      const v = val(), at = v.indexOf('=');
      if (at < 1) throw new Error('--evidence must be TYPE=REF');
      out.evidence.push({ type: v.slice(0, at), ref: v.slice(at + 1) });
    } else if (!a.startsWith('--') && out.id === undefined) out.id = a;
    else throw new Error(`unknown option ${a}`);
  }
  if (out.id === undefined) throw new Error('a relationship id is required');
  return out;
}

// -> the text to print. Writes only with --confirm.
function run(argv) {
  const a = parseArgs(argv), opts = a.root ? { root: a.root } : {};
  if (!a.confirm) return JSON.stringify(RS.readDraft(a.id, opts), null, 2) + '\nNothing was changed. To review it, add --reviewer NAME and --confirm.';
  if (a.evidence.length) opts.evidence = a.evidence;
  if (a.setting !== undefined) opts.context = { setting: a.setting };
  const rel = RS.promoteToReviewed(a.id, { ...opts, reviewedBy: a.reviewer });
  return `Reviewed ${rel.id} version ${rel.version} by ${rel.reviewedBy}.`;
}

function selftest() {
  const assert = require('assert');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-review-'));
  const r = ['--root', root];
  try {
    RS.createRelationship({ id: 'fever-temperature', trigger: { anyOf: ['http://snomed.info/sct|386661006'] }, form: { id: 'body-temperature', version: 1 },
      rationale: 'Selftest only (synthetic).', provenance: { source: 'selftest' }, createdBy: 'author' }, { root });
    assert.ok(run(['fever-temperature', ...r]).includes('Nothing was changed'));
    const full = ['fever-temperature', ...r, '--reviewer', 'Test Reviewer', '--evidence', 'other=selftest only, not clinical evidence', '--setting', 'synthetic'];
    assert.ok(run(full).includes('Nothing was changed'), 'without --confirm nothing is written');
    assert.deepStrictEqual(RS.listReleasable({ root }), []);
    assert.throws(() => run(['fever-temperature', ...r, '--confirm']), { code: 'person-required' });
    assert.throws(() => run(['fever-temperature', ...r, '--reviewer', 'Test Reviewer', '--confirm']), { code: 'not-reviewable' }, 'no evidence');
    assert.strictEqual(run([...full, '--confirm']), 'Reviewed fever-temperature version 1 by Test Reviewer.');
    assert.deepStrictEqual(RS.listReleasable({ root }).map(x => x.status), ['reviewed']);
    assert.throws(() => run([...full, '--confirm']), { code: 'draft-not-found' });
    for (const bad of [[], ['x', '--reviewer'], ['x', '--evidence', 'noequals'], ['x', '--bogus'], ['x', 'y']]) assert.throws(() => parseArgs(bad), Error, JSON.stringify(bad));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log('review selftest OK');
}

module.exports = { parseArgs, run };
if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest();
  else {
    try { console.log(run(process.argv.slice(2))); }
    catch (e) {
      console.error(`error: ${e.message}` + (e.code ? '' : '\n' + USAGE));
      (e.errors || []).forEach(x => console.error(`  ${x.path}: ${x.message}`));
      process.exit(1);
    }
  }
}

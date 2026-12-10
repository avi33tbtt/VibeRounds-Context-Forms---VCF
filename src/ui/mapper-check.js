#!/usr/bin/env node
'use strict';
// Tests for the relationship mapper page (T-052a): static rules, the spec the page produces, the view filter, and the real routes.
// The real DOM is NOT covered here (docs/UI-CHECK.md).   node src/ui/mapper-check.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const ROOT = path.join(__dirname, '..', '..');

async function selftest() {
  const M = require('../../ui/mapper');
  const { start } = require('../server/app');
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

  // 1. static rules
  const js = read('ui/mapper.js'), html = read('ui/mapper.html');
  for (const bad of ['innerHTML', 'eval(', 'new Function', 'document.write', 'localStorage', 'sessionStorage', 'document.cookie', 'XMLHttpRequest', 'WebSocket', '/promote'])
    assert.ok(!js.includes(bad) && !html.includes(bad), 'not allowed: ' + bad);
  assert.ok(!/https?:\/\//.test(html) && !/\son\w+=/.test(html), 'no external URL or inline handler in the page');
  assert.deepStrictEqual(html.match(/<script[^>]*>/g), ['<script src="/ui/mapper.js">']);
  assert.ok(!/<option>reviewed<\/option>/.test(html.slice(html.indexOf('id="r-status"'), html.indexOf('id="r-by"'))), 'a new relationship cannot be marked reviewed');

  // 2. the Fever relationship entered on the page has the same trigger and conditions as the demo one
  const demo = JSON.parse(read('fixtures/relationships/fever-temperature.json'));
  const spec = M.toSpec({ id: 'fever-temperature', status: 'proposed', formId: 'body-temperature', formVersion: 1, doneDays: '7', recentDays: '7', recentConcept: ' http://loinc.org|8310-5 ',
    setting: 'outpatient (synthetic demo)', rationale: 'Synthetic test.', evidenceType: '', evidenceRef: '', createdBy: 'tester' }, demo.trigger.anyOf);
  assert.deepStrictEqual(spec.trigger, demo.trigger);
  assert.deepStrictEqual(spec.evidence, []);
  const bare = M.toSpec({ id: 'x', formId: 'hba1c', formVersion: 1 }, demo.trigger.anyOf);
  assert.ok(!('when' in bare.trigger));

  // 3. view filter
  const row = (id, status, origin, form) => ({ relationship: { id, status, origin, form: { id: form }, trigger: { anyOf: demo.trigger.anyOf } } });
  const rows = [row('a', 'reviewed', 'human', 'body-temperature'), row('b', 'proposed', 'llm', 'hba1c')];
  const ids = v => M.filterRows(rows, v).map(r => r.relationship.id);
  assert.deepStrictEqual(ids({}), ['a', 'b']);
  assert.deepStrictEqual(ids({ reviewedOnly: true }), ['a']);
  assert.deepStrictEqual(ids({ status: 'proposed' }), ['b']);
  assert.deepStrictEqual(ids({ origin: 'llm' }), ['b']);
  assert.deepStrictEqual(ids({ form: 'temp' }), ['a']);
  assert.deepStrictEqual(ids({ concept: '386661006' }), ['a', 'b']);
  assert.deepStrictEqual(ids({ concept: 'nothing' }), []);

  // 4. the real server, on an empty temp folder
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-mapper-'));
  const server = await start({ root, port: 0, allowAuthoring: true, demo: true });
  const url = p => `http://127.0.0.1:${server.address().port}${p}`;
  const post = body => fetch(url('/authoring/relationships'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (const n of ['mapper.html', 'mapper.js']) assert.strictEqual((await fetch(url('/ui/' + n))).status, 200, n);
    let r = await post(spec);
    assert.strictEqual(r.status, 201, await r.clone().text());
    const listed = (await (await fetch(url('/relationships'))).json()).relationships;
    assert.deepStrictEqual(M.filterRows(listed, {}).map(x => x.relationship.id), ['fever-temperature']);
    assert.deepStrictEqual(M.filterRows(listed, { reviewedOnly: true }), []);
    assert.strictEqual((await post(spec)).status, 409, 'an existing draft is not overwritten');
    assert.strictEqual((await post({ ...bare, createdBy: 'tester' })).status, 422, 'a missing rationale is refused');
  } finally {
    server.close(); server.closeAllConnections();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('mapper-check selftest OK');
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });
  else console.log('usage: node src/ui/mapper-check.js --selftest');
}

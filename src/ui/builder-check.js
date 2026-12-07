#!/usr/bin/env node
'use strict';
// Tests for the form builder page (T-034): static rules, the spec the page produces, and the two authoring routes it uses.
// The real DOM is NOT covered here (docs/UI-CHECK.md).   node src/ui/builder-check.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const ROOT = path.join(__dirname, '..', '..');

async function selftest() {
  const B = require('../../ui/builder');
  const { buildForm } = require('../forms/builder');
  const { start } = require('../server/app');
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

  // 1. static rules
  const js = read('ui/builder.js'), html = read('ui/builder.html');
  for (const bad of ['innerHTML', 'eval(', 'new Function', 'document.write', 'localStorage', 'sessionStorage', 'document.cookie', 'XMLHttpRequest', 'WebSocket'])
    assert.ok(!js.includes(bad) && !html.includes(bad), 'not allowed: ' + bad);
  assert.ok(!/https?:\/\//.test(html) && !/\son\w+=/.test(html), 'no external URL or inline handler in the page');
  assert.deepStrictEqual(html.match(/<script[^>]*>/g), ['<script src="/ui/renderer.js">', '<script src="/ui/builder.js">']);
  assert.ok(html.includes('Not for clinical use'));

  // 2. the temperature form entered field by field equals the starter's Questionnaire
  const item = B.toItem({ linkId: ' body-temperature ', text: 'Body temperature', type: 'decimal', kind: 'measurement', code: '8310-5', system: '', unit: 'Cel', required: true, options: '', whenQuestion: '' }, []);
  const spec = B.toSpec({ id: 'body-temperature', title: 'Body temperature', version: '1', createdBy: 'tester' }, [item]);
  assert.deepStrictEqual(buildForm(spec).questionnaire, JSON.parse(read('forms/drafts/body-temperature.json')).questionnaire);
  const choice = B.toItem({ linkId: 'c', text: 'C', type: 'choice', kind: 'other', code: '1', options: 'a = Alpha\n\n b=Beta ', whenQuestion: 'body-temperature', whenOperator: '>', whenAnswer: '38' }, [item]);
  assert.deepStrictEqual(choice.options, [{ code: 'a', display: 'Alpha' }, { code: 'b', display: 'Beta' }]);
  assert.deepStrictEqual(choice.enableWhen, [{ question: 'body-temperature', operator: '>', answer: 38 }]);

  // T-031: a choice item built from the page's fields validates and renders with its coded options
  const pick = B.toItem({ linkId: 'site', text: 'Site', type: 'choice', kind: 'other', code: '386661006', options: '386661006 = Fever\n38341003 = Hypertension' }, []);
  const shown = require('../../ui/renderer').renderHtml(buildForm(B.toSpec({ id: 'c', title: 'C', version: '1', createdBy: 'tester' }, [pick])).questionnaire);
  for (const want of ['value="http://snomed.info/sct|386661006">Fever<', 'value="http://snomed.info/sct|38341003">Hypertension<']) assert.ok(shown.includes(want), want);

  // 3. server routes, on an empty temp folder
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-builder-'));
  const on = await start({ root, port: 0, allowAuthoring: true }), off = await start({ root, port: 0 });
  const url = (s, p) => `http://127.0.0.1:${s.address().port}${p}`;
  const post = (s, body) => fetch(url(s, '/authoring/build'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (const n of ['builder.html', 'builder.js']) assert.strictEqual((await fetch(url(on, '/ui/' + n))).status, 200, n);
    assert.strictEqual((await post(off, spec)).status, 404, 'no build route without --allow-authoring');
    assert.strictEqual((await fetch(url(off, '/authoring/concepts?q=fever'))).status, 404, 'no search route without --allow-authoring');
    const found = await (await fetch(url(on, '/authoring/concepts?q=temperature'))).json();
    assert.ok(found.concepts.some(c => c.code === '8310-5'));
    assert.strictEqual((await fetch(url(on, '/authoring/concepts?q=a&system=icd'))).status, 400);
    let r = await post(on, spec);
    assert.strictEqual(r.status, 200);
    const { form } = await r.json();
    assert.deepStrictEqual(form, buildForm(spec));
    assert.deepStrictEqual(fs.readdirSync(root), [], 'build writes nothing');
    r = await post(on, B.toSpec({ id: 'x', title: 'X', version: '1', createdBy: 'tester' }, [B.toItem({ linkId: 'a', text: 'A', type: 'decimal', kind: 'measurement', code: '8310-5' }, [])]));
    assert.strictEqual(r.status, 422, 'a measurement without a unit is refused');
    assert.ok((await r.json()).error.errors.length > 0);
    r = await fetch(url(on, '/authoring/forms/body-temperature'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) });
    assert.strictEqual(r.status, 200);
    assert.ok(fs.existsSync(path.join(root, 'forms', 'drafts', 'body-temperature.json')));
  } finally {
    on.close(); off.close(); on.closeAllConnections(); off.closeAllConnections();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('builder-check selftest OK');
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });
  else console.log('usage: node src/ui/builder-check.js --selftest');
}

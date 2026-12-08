#!/usr/bin/env node
'use strict';
// Tests for the AI settings page (T-100a): ui/llm.js (settings kept in the browser, one request to OpenRouter), ui/llm.html,
// and the server's per-page CSP. No network: the OpenRouter call is a fake fetch. The real DOM is NOT covered (docs/UI-CHECK.md).
//   node src/ui/llm-check.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const Module = require('module');
const ROOT = path.join(__dirname, '..', '..');
const LLM_PATH = path.join(ROOT, 'ui', 'llm.js');
const KEY = 'sk-or-v1-abcdef1234567890WXYZ';
const MODEL = 'vendor/some-model:free';

function loadFrom(src) { const m = new Module(LLM_PATH); m.filename = LLM_PATH; m.paths = Module._nodeModulePaths(path.dirname(LLM_PATH)); m._compile(src, LLM_PATH); return m.exports; }
function stripComments(src) { return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/\s.*$/gm, '$1'); }

function fakeStorage(init, o) {
  const m = new Map(Object.entries(init || {})), opt = o || {};
  return {
    getItem: k => { if (opt.throwGet) throw new Error('blocked'); return m.has(k) ? m.get(k) : null; },
    setItem: (k, v) => { if (opt.throwSet) throw new Error('blocked'); m.set(k, String(v)); },
    removeItem: k => { if (opt.throwRemove) throw new Error('blocked'); m.delete(k); },
    map: m
  };
}
// A fake fetch: handler(callIndex, url, init) -> { status, body } (or a promise of it, or throws). Records every call.
function fakeFetch(handler) {
  const calls = [];
  const f = (url, init) => {
    const n = calls.length; calls.push({ url, init });
    return Promise.resolve().then(() => handler(n, url, init)).then(r => (r === undefined ? undefined : { status: r.status, ok: r.status >= 200 && r.status < 300, text: async () => r.body }));
  };
  f.calls = calls; return f;
}
const answer = t => ({ status: 200, body: JSON.stringify({ choices: [{ message: { role: 'assistant', content: t } }] }) });

function fakeEl(id) {
  const set = new Set(); let text = '';
  return { id, value: '', children: [], listeners: {}, classList: { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c) },
    get textContent() { return text; }, set textContent(v) { text = String(v); this.children = []; },
    appendChild(c) { this.children.push(c); return c; }, addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); } };
}
function fakeDoc(extra) {
  const els = {};
  for (const id of ['llm-key', 'llm-model', 'llm-save', 'llm-test', 'llm-clear', 'llm-summary', 'llm-status'].concat(extra ? ['d-q', 'd-search', 'd-results', 'd-chosen', 'd-by', 'd-go', 'd-save', 'd-status', 'd-errors', 'd-preview'] : [])) els[id] = fakeEl(id);
  return { els, getElementById: id => els[id] || null, createElement: () => fakeEl('new'), get cookie() { throw new Error('document.cookie touched'); }, get localStorage() { throw new Error('document.localStorage touched'); }, get sessionStorage() { throw new Error('sessionStorage touched'); } };
}
const click = (doc, id) => Promise.all((doc.els[id].listeners.click || []).map(f => f()));

// Everything that must hold. Run on the real module, then again on deliberately broken copies (each must fail).
async function suite(L) {
  // ---- A. settings
  for (const good of [KEY, '  ' + KEY + '  ', 'abcdefgh']) assert.strictEqual(L.cleanKey(good), good.trim());
  for (const bad of ['', 'short', 'has space inside key', 'x'.repeat(501), 5, null, undefined, {}, 'é'.repeat(10)]) assert.strictEqual(L.cleanKey(bad), '', 'bad key: ' + String(bad).slice(0, 12));
  for (const good of ['openai/gpt-4o-mini', 'a/b:free', ' vendor/model ']) assert.strictEqual(L.cleanModel(good), good.trim());
  for (const bad of ['', 'ab', 'bad model', 'a'.repeat(101), '<script>', 'a/b"c', 7, null]) assert.strictEqual(L.cleanModel(bad), '', 'bad model: ' + String(bad).slice(0, 12));
  assert.deepStrictEqual(L.checkSettings({}), { ok: true, errors: [] });
  assert.deepStrictEqual(L.checkSettings({ apiKey: '', model: '' }).ok, true);
  for (const bad of [{ apiKey: 'short' }, { model: 'x y' }, { apiKey: 5 }, { model: 5 }]) assert.strictEqual(L.checkSettings(bad).ok, false, JSON.stringify(bad));

  let st = fakeStorage();
  assert.deepStrictEqual(L.loadSettings(st), { apiKey: '', model: '' });
  let r = L.saveSettings(st, { apiKey: KEY, model: MODEL });
  assert.strictEqual(r.ok, true); assert.deepStrictEqual(r.settings, { apiKey: KEY, model: MODEL });
  assert.deepStrictEqual(L.loadSettings(st), { apiKey: KEY, model: MODEL });
  r = L.saveSettings(st, { apiKey: '', model: 'other/model' });                         // an empty key keeps the saved key
  assert.strictEqual(r.ok, true); assert.deepStrictEqual(L.loadSettings(st), { apiKey: KEY, model: 'other/model' }, 'empty key keeps the saved key');
  r = L.saveSettings(st, { apiKey: 'abcdefgh12345', model: '' });                       // an empty model keeps the saved model
  assert.deepStrictEqual(L.loadSettings(st), { apiKey: 'abcdefgh12345', model: 'other/model' }, 'empty model keeps the saved model');
  L.saveSettings(st, { apiKey: KEY, model: MODEL });
  r = L.saveSettings(st, { apiKey: 'short', model: 'would/be-saved' });                // one bad field: nothing is written
  assert.deepStrictEqual([r.ok, r.code], [false, 'bad-settings']); assert.ok(r.errors.length >= 1);
  assert.deepStrictEqual(L.loadSettings(st), { apiKey: KEY, model: MODEL }, 'a refused save writes nothing');
  r = L.saveSettings(st, {}); assert.deepStrictEqual([r.ok, r.code], [false, 'nothing-to-save']);
  r = L.saveSettings(null, { apiKey: KEY, model: MODEL }); assert.deepStrictEqual([r.ok, r.code], [false, 'no-storage']);
  r = L.saveSettings(fakeStorage({}, { throwSet: true }), { apiKey: KEY, model: MODEL }); assert.deepStrictEqual([r.ok, r.code], [false, 'no-storage']);
  assert.deepStrictEqual(L.loadSettings(null), { apiKey: '', model: '' });
  assert.deepStrictEqual(L.loadSettings(fakeStorage({}, { throwGet: true })), { apiKey: '', model: '' });
  assert.deepStrictEqual(L.loadSettings(fakeStorage({ [L.KEY_NAME]: 'bad key with spaces', [L.MODEL_NAME]: 'x' })), { apiKey: '', model: '' }, 'junk in storage is ignored');
  assert.deepStrictEqual(L.clearSettings(st), { ok: true }); assert.deepStrictEqual(L.loadSettings(st), { apiKey: '', model: '' }); assert.strictEqual(st.map.size, 0);
  assert.deepStrictEqual(L.clearSettings(null), { ok: true });
  assert.strictEqual(L.clearSettings(fakeStorage({}, { throwRemove: true })).ok, false);

  const d = L.describeSettings({ apiKey: KEY, model: MODEL });
  assert.deepStrictEqual(d, { hasKey: true, keyLast4: 'WXYZ', model: MODEL });
  assert.ok(!JSON.stringify(d).includes(KEY), 'the description never holds the key');
  assert.strictEqual(L.describeSettings({ apiKey: 'abcdefgh', model: '' }).keyLast4, '', 'a short key shows no characters');
  assert.deepStrictEqual(L.describeSettings(null), { hasKey: false, keyLast4: '', model: '' });

  // ---- B. the request
  const settings = { apiKey: KEY, model: MODEL }, messages = [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }];
  let f = fakeFetch(() => answer('hello'));
  let out = await L.askModel({ fetch: f, settings, messages });
  assert.deepStrictEqual(out, { ok: true, text: 'hello' });
  assert.strictEqual(f.calls.length, 1); const { url, init } = f.calls[0];
  assert.strictEqual(url, L.OR_URL); assert.strictEqual(url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.strictEqual(init.method, 'POST'); assert.strictEqual(init.headers.Authorization, 'Bearer ' + KEY); assert.strictEqual(init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(init.body);
  assert.deepStrictEqual([body.model, body.max_tokens, body.temperature], [MODEL, 1500, 0]); assert.deepStrictEqual(body.messages, messages);
  assert.ok(!init.body.includes(KEY), 'the key is only in the header, never in the body');
  f = fakeFetch(() => answer('x')); await L.askModel({ fetch: f, settings, messages, maxTokens: 50.7 }); assert.strictEqual(JSON.parse(f.calls[0].init.body).max_tokens, 50);

  for (const [status, re] of [[401, /rejected the API key/], [402, /no credits/], [404, /Model not found/], [408, /timed out/], [429, /Rate limited/], [403, /Forbidden/], [400, /400/], [500, /HTTP 500/]]) {
    f = fakeFetch(() => ({ status, body: JSON.stringify({ error: { message: 'secret echo ' + KEY } }) }));
    out = await L.askModel({ fetch: f, settings, messages });
    assert.deepStrictEqual([out.ok, out.error.code], [false, 'http-' + status]); assert.ok(re.test(out.error.message), status + ': ' + out.error.message);
    assert.ok(!JSON.stringify(out).includes(KEY), 'no answer contains the key');
  }
  f = fakeFetch(() => { throw new Error('failed for ' + KEY); }); out = await L.askModel({ fetch: f, settings, messages });
  assert.deepStrictEqual([out.ok, out.error.code, out.error.message], [false, 'network', 'Cannot reach OpenRouter.']);
  f = fakeFetch(() => undefined); out = await L.askModel({ fetch: f, settings, messages }); assert.strictEqual(out.error.code, 'network');
  const slow = (u, i) => new Promise((_, rej) => i.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  out = await L.askModel({ fetch: slow, settings, messages, timeoutMs: 30 }); assert.deepStrictEqual([out.ok, out.error.code], [false, 'timeout']);
  f = fakeFetch(() => ({ status: 200, body: 'not json' })); assert.strictEqual((await L.askModel({ fetch: f, settings, messages })).error.code, 'bad-answer');
  for (const b of [{ choices: [] }, { choices: [{ message: { content: '   ' } }] }, { choices: [{ message: { content: 5 } }] }, {}, { choices: [null] }]) {
    f = fakeFetch(() => ({ status: 200, body: JSON.stringify(b) })); assert.strictEqual((await L.askModel({ fetch: f, settings, messages })).error.code, 'empty-answer', JSON.stringify(b));
  }
  // refused before any request
  const never = fakeFetch(() => answer('no'));
  for (const [o, code] of [
    [{ settings: { apiKey: '', model: MODEL }, messages }, 'no-key'], [{ settings: { apiKey: 'short', model: MODEL }, messages }, 'no-key'], [{ settings: { model: MODEL }, messages }, 'no-key'],
    [{ settings: { apiKey: KEY, model: '' }, messages }, 'no-model'], [{ settings: { apiKey: KEY, model: 'bad model' }, messages }, 'no-model'],
    [{ settings, messages: [] }, 'bad-messages'], [{ settings, messages: 'hi' }, 'bad-messages'], [{ settings }, 'bad-messages'], [{ settings, messages: [{ role: 'tool', content: 'x' }] }, 'bad-messages'], [{ settings, messages: [{ role: 'user', content: '' }] }, 'bad-messages'], [{ settings, messages: [null] }, 'bad-messages']
  ]) { out = await L.askModel(Object.assign({ fetch: never }, o)); assert.deepStrictEqual([out.ok, out.error.code], [false, code]); }
  assert.strictEqual(never.calls.length, 0, 'a refused request sends nothing');
  out = await L.askModel({ settings, messages }); assert.strictEqual(out.error.code, 'no-fetch');
  out = await L.askModel(undefined); assert.strictEqual(out.ok, false);
  f = fakeFetch(() => answer('OK')); out = await L.testConnection({ fetch: f, settings });
  assert.deepStrictEqual([out.ok, out.message], [true, 'Connected. The model answered.']); assert.strictEqual(JSON.parse(f.calls[0].init.body).max_tokens, 8);
  f = fakeFetch(() => ({ status: 401, body: '{}' })); out = await L.testConnection({ fetch: f, settings }); assert.deepStrictEqual([out.ok, out.error.code], [false, 'http-401']);

  // ---- C. the page wiring (fake doc, fake fetch, fake storage)
  let doc = fakeDoc(); st = fakeStorage(); f = fakeFetch(() => answer('OK'));
  let app = L.createLlmApp({ doc, fetch: f, storage: st });
  assert.strictEqual(app.start(), true); assert.strictEqual(doc.els['llm-summary'].textContent, 'No key saved. No model saved.');
  doc.els['llm-key'].value = KEY; doc.els['llm-model'].value = MODEL; await click(doc, 'llm-save');
  assert.deepStrictEqual(L.loadSettings(st), { apiKey: KEY, model: MODEL }, 'saved in the browser storage');
  assert.strictEqual(doc.els['llm-key'].value, '', 'the typed key does not stay in the field');
  const shown = doc.els['llm-summary'].textContent + '|' + doc.els['llm-status'].textContent;
  assert.ok(shown.includes('ends in WXYZ') && shown.includes(MODEL) && !shown.includes(KEY) && !shown.includes('sk-or'), 'the page shows the last 4 characters and never the key: ' + shown);
  assert.ok(!doc.els['llm-status'].classList.contains('err')); assert.strictEqual(f.calls.length, 0, 'saving sends nothing anywhere');
  doc.els['llm-key'].value = 'short'; await click(doc, 'llm-save');
  assert.ok(/API key must be/.test(doc.els['llm-status'].textContent) && doc.els['llm-status'].classList.contains('err')); assert.deepStrictEqual(L.loadSettings(st), { apiKey: KEY, model: MODEL });
  doc.els['llm-key'].value = 'zzzzzzzzzzzz'; await click(doc, 'llm-test');                // the saved key is used, not what is in the field
  assert.strictEqual(f.calls.length, 1); assert.strictEqual(f.calls[0].init.headers.Authorization, 'Bearer ' + KEY); assert.strictEqual(doc.els['llm-status'].textContent, 'Connected. The model answered.');
  f = fakeFetch(() => ({ status: 401, body: '{}' })); app = L.createLlmApp({ doc: (doc = fakeDoc()), fetch: f, storage: st }); app.start();
  await click(doc, 'llm-test'); assert.ok(/rejected the API key/.test(doc.els['llm-status'].textContent) && doc.els['llm-status'].classList.contains('err') && !doc.els['llm-status'].textContent.includes(KEY));
  assert.strictEqual(doc.els['llm-model'].value, MODEL, 'the saved model is shown again after a reload');
  // a slow first answer must not overwrite a newer one
  let release; const gate = new Promise(r => { release = r; });
  f = fakeFetch(n => (n === 0 ? gate.then(() => answer('OK')) : { status: 429, body: '{}' })); app = L.createLlmApp({ doc: (doc = fakeDoc()), fetch: f, storage: st }); app.start();
  const p1 = click(doc, 'llm-test'); const p2 = click(doc, 'llm-test'); await p2;
  assert.ok(/Rate limited/.test(doc.els['llm-status'].textContent)); release(); await p1;
  assert.ok(/Rate limited/.test(doc.els['llm-status'].textContent), 'a stale answer is dropped: ' + doc.els['llm-status'].textContent);
  // clear
  doc.els['llm-key'].value = 'leftover-text'; await click(doc, 'llm-clear');
  assert.deepStrictEqual(L.loadSettings(st), { apiKey: '', model: '' }); assert.strictEqual(doc.els['llm-key'].value, ''); assert.strictEqual(doc.els['llm-model'].value, '');
  assert.strictEqual(doc.els['llm-summary'].textContent, 'No key saved. No model saved.');
  // no storage: said, and nothing is kept
  doc = fakeDoc(); app = L.createLlmApp({ doc, fetch: fakeFetch(() => answer('x')), storage: null }); app.start();
  assert.ok(/does not allow saving/.test(doc.els['llm-status'].textContent) && doc.els['llm-status'].classList.contains('err'));
  doc.els['llm-key'].value = KEY; doc.els['llm-model'].value = MODEL; await click(doc, 'llm-save'); assert.ok(/cannot be kept/.test(doc.els['llm-status'].textContent));
  await click(doc, 'llm-test'); assert.ok(/No API key saved/.test(doc.els['llm-status'].textContent));
  assert.strictEqual(L.createLlmApp({ doc: { getElementById: () => null }, fetch: f, storage: st }).start(), false, 'a page without the elements does nothing');
}


// ---- T-100b: draft a form from a concept. The REAL form builder is the validator behind the fake server, so a refusal is a real refusal.
const builder = require('../forms/builder');
const CONCEPT = { system: 'http://loinc.org', code: '8310-5', display: 'Body temperature' };
const GOOD = { title: 'Body temperature (draft)', items: [{ linkId: 'body-temperature', text: 'Body temperature', type: 'decimal', kind: 'measurement', concept: { code: '8310-5' }, unit: 'Cel', required: true }] };
const reply = o => answer(typeof o === 'string' ? o : JSON.stringify(o));
function router(orReplies, over) {   // OpenRouter answers come from orReplies (a function of the OpenRouter call number); /authoring/* is a fake of the server
  let or = 0; const o = over || {};
  const f = fakeFetch((n, url, init) => {
    if (url === 'https://openrouter.ai/api/v1/chat/completions') { const i = or++; return typeof orReplies === 'function' ? orReplies(i, init) : orReplies; }
    if (url === '/authoring/build') {
      if (o.build) return o.build(init);
      try { return { status: 200, body: JSON.stringify({ form: builder.buildForm(JSON.parse(init.body)) }) }; }
      catch (e) { if (e instanceof builder.BuilderError) return { status: 422, body: JSON.stringify({ error: { code: e.code, message: e.message, errors: e.errors } }) }; throw e; }
    }
    if (url === '/authoring/llm-log') return o.log ? o.log(init) : { status: 201, body: JSON.stringify({ logged: 'x', seq: 1 }) };
    if (url.startsWith('/authoring/forms/')) return o.put ? o.put(init, url) : { status: 200, body: JSON.stringify({ saved: 'forms/drafts/' + decodeURIComponent(url.slice(17)) + '.json' }) };
    if (url.startsWith('/authoring/concepts')) return o.concepts ? o.concepts(url) : { status: 200, body: JSON.stringify({ concepts: [CONCEPT] }) };
    throw new Error('unexpected url ' + url);
  });
  return f;
}
const S = { apiKey: KEY, model: MODEL };

async function draftSuite(L) {
  // prompt
  const msgs = L.buildDraftMessages(CONCEPT);
  assert.deepStrictEqual(msgs.map(m => m.role), ['system', 'user']);
  assert.ok(msgs[1].content.includes('8310-5') && msgs[1].content.includes('Body temperature') && msgs[1].content.includes('http://loinc.org'));
  assert.ok(!/Patient|Bundle/.test(JSON.stringify(msgs)) && /only|nothing else/i.test(msgs[0].content) && /id, version, status, origin/.test(msgs[0].content));

  // reply parsing: one JSON object only
  assert.strictEqual(L.parseDraftReply(JSON.stringify(GOOD)).ok, true);
  assert.strictEqual(L.parseDraftReply('```json\n' + JSON.stringify(GOOD) + '\n```').ok, true, 'one fenced block is tolerated');
  for (const [t, code] of [['', 'empty-answer'], ['   ', 'empty-answer'], ['Sure! ' + JSON.stringify(GOOD), 'not-json-only'], [JSON.stringify(GOOD) + '\nHope this helps', 'not-json-only'], ['```json\n' + JSON.stringify(GOOD) + '\n```\nNote: check codes', 'not-json-only'],
    ['{"items": [}', 'bad-json'], ['[]', 'not-json-only'], ['{"title":"x"}', 'no-items'], ['{"items":[]}', 'no-items'], ['{"items":"x"}', 'no-items'], [JSON.stringify({ items: Array(13).fill(GOOD.items[0]) }), 'too-many-items'], [5, 'empty-answer']]) {
    const r = L.parseDraftReply(t); assert.deepStrictEqual([r.ok, r.error && r.error.code], [false, code], String(t).slice(0, 30));
  }

  // a good draft: the model's extras are ignored; origin, status, author, id and concept are set by the page
  let f = router(reply(Object.assign({}, GOOD, { id: 'hba1c', version: 9, status: 'released', origin: 'human', createdBy: 'Dr Someone', reviewedBy: 'Dr Else', checksum: 'x', contextConcepts: ['a|b'] })));
  let r = await L.draftForm({ fetch: f, settings: S, concept: CONCEPT, createdBy: ' Tester ' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual([r.form.origin, r.form.status, r.form.id, r.form.version, r.form.createdBy], ['llm', 'draft', 'llm-body-temperature', 1, 'Tester']);
  assert.strictEqual(r.form.reviewedBy, undefined); assert.deepStrictEqual(r.form.contextConcepts, ['http://loinc.org|8310-5']); assert.ok(/LLM draft \(vendor\/some-model:free via OpenRouter\), not reviewed/.test(r.form.provenance.source));
  assert.deepStrictEqual(f.calls.map(c => c.url), ['https://openrouter.ai/api/v1/chat/completions', '/authoring/build'], 'one model call, one check, nothing saved');
  assert.deepStrictEqual(JSON.parse(f.calls[0].init.body).messages, L.buildDraftMessages(CONCEPT));
  assert.ok(!f.calls[1].init.body.includes(KEY), 'the key never goes to the VCF server');
  r = await L.draftForm({ fetch: router(reply('```json\n' + JSON.stringify(GOOD) + '\n```')), settings: S, concept: CONCEPT, createdBy: 'T' }); assert.strictEqual(r.ok, true);

  // bad drafts are refused with the validator's reasons, and nothing is saved
  const noUnit = { title: 'x', items: [Object.assign({}, GOOD.items[0], { unit: undefined })] };
  const wrongSys = { title: 'x', items: [Object.assign({}, GOOD.items[0], { concept: { code: '8310-5', system: 'http://snomed.info/sct' } })] };
  const dupId = { title: 'x', items: [GOOD.items[0], GOOD.items[0]] };
  for (const bad of [noUnit, wrongSys, dupId]) {
    f = router(reply(bad)); r = await L.draftForm({ fetch: f, settings: S, concept: CONCEPT, createdBy: 'T' });
    assert.deepStrictEqual([r.ok, r.error.code], [false, 'refused']); assert.ok(r.error.errors.length >= 1 && r.error.errors.every(x => typeof x === 'string' && x));
    assert.ok(!f.calls.some(c => c.url.startsWith('/authoring/forms/')), 'a refused draft is never saved');
  }
  assert.ok(/unit/.test((await L.draftForm({ fetch: router(reply(noUnit)), settings: S, concept: CONCEPT, createdBy: 'T' })).error.errors.join(' ')), 'the validator reason is shown');
  for (const [t, code] of [['Here is your form: ' + JSON.stringify(GOOD), 'not-json-only'], [JSON.stringify({ items: [] }), 'no-items']]) {
    f = router(reply(t)); r = await L.draftForm({ fetch: f, settings: S, concept: CONCEPT, createdBy: 'T' });
    assert.deepStrictEqual([r.ok, r.error.code], [false, code]); assert.strictEqual(f.calls.length, 1, 'an unusable answer is not even sent to the checks');
  }

  // stops before any request, and failures of each side
  f = router(reply(GOOD));
  for (const [o, code] of [[{ concept: null, createdBy: 'T' }, 'no-concept'], [{ concept: { code: 'x' }, createdBy: 'T' }, 'no-concept'], [{ concept: CONCEPT, createdBy: '  ' }, 'created-by-required'], [{ concept: CONCEPT }, 'created-by-required']]) {
    r = await L.draftForm(Object.assign({ fetch: f, settings: S }, o)); assert.deepStrictEqual([r.ok, r.error.code], [false, code]);
  }
  assert.strictEqual(f.calls.length, 0, 'nothing is sent without a concept and a named author');
  f = router(reply(GOOD)); r = await L.draftForm({ fetch: f, settings: { apiKey: '', model: MODEL }, concept: CONCEPT, createdBy: 'T' }); assert.strictEqual(r.error.code, 'no-key'); assert.strictEqual(f.calls.length, 0);
  f = router({ status: 401, body: '{}' }); r = await L.draftForm({ fetch: f, settings: S, concept: CONCEPT, createdBy: 'T' }); assert.strictEqual(r.error.code, 'http-401'); assert.strictEqual(f.calls.length, 1, 'no check call after a model error');
  r = await L.draftForm({ fetch: router(reply(GOOD), { build: () => ({ status: 404, body: '{}' }) }), settings: S, concept: CONCEPT, createdBy: 'T' }); assert.strictEqual(r.error.code, 'authoring-off');
  r = await L.draftForm({ fetch: router(reply(GOOD), { build: () => ({ status: 500, body: 'oops at /srv/x.js:1' }) }), settings: S, concept: CONCEPT, createdBy: 'T' }); assert.deepStrictEqual([r.error.code, r.error.message.includes('/srv')], ['build-failed', false]);
  r = await L.draftForm({ fetch: router(reply(GOOD), { build: () => { throw new Error('down'); } }), settings: S, concept: CONCEPT, createdBy: 'T' }); assert.strictEqual(r.error.code, 'unreachable');
  const human = JSON.parse(JSON.stringify(builder.buildForm({ id: 'x', title: 'X', createdBy: 'T', items: GOOD.items })));   // origin human
  r = await L.draftForm({ fetch: router(reply(GOOD), { build: () => ({ status: 200, body: JSON.stringify({ form: human }) }) }), settings: S, concept: CONCEPT, createdBy: 'T' }); assert.strictEqual(r.error.code, 'unexpected-form', 'a form that is not an llm draft is never used');

  // saving
  const form = (await L.draftForm({ fetch: router(reply(GOOD)), settings: S, concept: CONCEPT, createdBy: 'T' })).form;
  f = router(reply(GOOD)); r = await L.saveDraft(f, form);
  assert.deepStrictEqual([r.ok, r.saved], [true, 'forms/drafts/llm-body-temperature.json']); assert.deepStrictEqual([f.calls[0].url, f.calls[0].init.method], ['/authoring/forms/llm-body-temperature', 'PUT']); assert.deepStrictEqual(JSON.parse(f.calls[0].init.body), form);
  for (const bad of [null, {}, human, Object.assign({}, form, { status: 'released' }), Object.assign({}, form, { origin: 'human' })]) { f = router(reply(GOOD)); r = await L.saveDraft(f, bad); assert.deepStrictEqual([r.ok, r.error.code, f.calls.length], [false, 'not-a-draft', 0]); }
  r = await L.saveDraft(router(reply(GOOD), { put: () => ({ status: 409, body: JSON.stringify({ error: { code: 'version-released', message: 'released' } }) }) }), form); assert.deepStrictEqual([r.ok, r.error.code], [false, 'save-refused']);
  r = await L.saveDraft(router(reply(GOOD), { put: () => ({ status: 404, body: '{}' }) }), form); assert.strictEqual(r.error.code, 'authoring-off');

  // page wiring
  let doc = fakeDoc(true), st = fakeStorage(); L.saveSettings(st, S);
  f = router(reply(GOOD)); let app = L.createDraftApp({ doc, fetch: f, storage: st });
  assert.strictEqual(app.start(), true); assert.strictEqual(L.createDraftApp({ doc: fakeDoc(false), fetch: f, storage: st }).start(), false, 'a page without the panel does nothing');
  await click(doc, 'd-save'); assert.ok(/Draft a form first/.test(doc.els['d-status'].textContent) && f.calls.length === 0, 'nothing to save yet');
  await click(doc, 'd-go'); assert.ok(/Choose a concept/.test(doc.els['d-status'].textContent) && f.calls.length === 0);
  doc.els['d-q'].value = 'temperature'; await click(doc, 'd-search');
  assert.strictEqual(f.calls[0].url, '/authoring/concepts?q=temperature'); assert.strictEqual(doc.els['d-results'].children.length, 1);
  const li = doc.els['d-results'].children[0]; assert.ok(li.textContent.includes('Body temperature') && li.textContent.includes('8310-5')); await Promise.all(li.children[0].listeners.click.map(g => g()));
  assert.ok(doc.els['d-chosen'].textContent.includes('8310-5'));
  await click(doc, 'd-go'); assert.ok(/Enter your name/.test(doc.els['d-status'].textContent) && doc.els['d-status'].classList.contains('err') && !f.calls.some(c => c.url.startsWith('https://')), 'no name, no model call');
  doc.els['d-by'].value = 'Tester'; await click(doc, 'd-go');
  assert.strictEqual(JSON.parse(doc.els['d-preview'].textContent).origin, 'llm'); assert.ok(/Not saved/.test(doc.els['d-status'].textContent) && !f.calls.some(c => c.url.startsWith('/authoring/forms/')), 'drafting never saves by itself');
  await click(doc, 'd-save'); assert.ok(/Saved forms\/drafts\/llm-body-temperature\.json \(origin llm, draft, not reviewed\)/.test(doc.els['d-status'].textContent));
  // a refused draft shows the reasons and keeps nothing
  f = router(reply(noUnit)); app = L.createDraftApp({ doc: (doc = fakeDoc(true)), fetch: f, storage: st }); app.start();
  doc.els['d-q'].value = 't'; await click(doc, 'd-search'); await Promise.all(doc.els['d-results'].children[0].children[0].listeners.click.map(g => g())); doc.els['d-by'].value = 'T'; await click(doc, 'd-go');
  assert.ok(/refused the draft/.test(doc.els['d-status'].textContent) && doc.els['d-errors'].children.length >= 1 && doc.els['d-preview'].textContent === '');
  await click(doc, 'd-save'); assert.ok(/Draft a form first/.test(doc.els['d-status'].textContent) && !f.calls.some(c => c.url.startsWith('/authoring/forms/')));
  // concept search with authoring off and a stale draft answer
  app = L.createDraftApp({ doc: (doc = fakeDoc(true)), fetch: router(reply(GOOD), { concepts: () => ({ status: 404, body: '{}' }) }), storage: st }); app.start(); await click(doc, 'd-search'); assert.ok(/Authoring is off/.test(doc.els['d-status'].textContent));
  let release; const gate = new Promise(r2 => { release = r2; });
  const second = Object.assign({}, GOOD, { title: 'SECOND' });
  f = router(i => (i === 0 ? gate.then(() => reply(GOOD)) : reply(second))); app = L.createDraftApp({ doc: (doc = fakeDoc(true)), fetch: f, storage: st }); app.start();
  doc.els['d-q'].value = 't'; await click(doc, 'd-search'); await Promise.all(doc.els['d-results'].children[0].children[0].listeners.click.map(g => g())); doc.els['d-by'].value = 'T';
  const g1 = click(doc, 'd-go'), g2 = click(doc, 'd-go'); await g2; assert.strictEqual(JSON.parse(doc.els['d-preview'].textContent).questionnaire.title, 'SECOND');
  release(); await g1; assert.strictEqual(JSON.parse(doc.els['d-preview'].textContent).questionnaire.title, 'SECOND', 'a stale draft answer is dropped');
}

// ---- T-101: propose relationships (real terminology, real relationship store behind a fake server; the model is a fake)
const TERM = require('../terminology');
const RS = require('../relationships/store');
const FEVER = 'http://snomed.info/sct|386661006', DM2 = 'http://snomed.info/sct|44054006';
const FORM = { id: 'body-temperature', title: 'Body temperature', version: 1, status: 'draft', contextConcepts: ['http://loinc.org|8310-5'] };
const GOODP = { proposals: [{ trigger: [{ code: '386661006', display: 'Fever' }], rationale: 'A recorded fever may make a temperature reading worth considering.' }] };
function prouter(orReplies, root, over) {   // OpenRouter = fake; /authoring/concepts = the real demo terminology; /authoring/relationships = the real store; /forms = a fixed list
  let or = 0; const o = over || {};
  return fakeFetch((n, url, init) => {
    if (url === 'https://openrouter.ai/api/v1/chat/completions') { const i = or++; return typeof orReplies === 'function' ? orReplies(i, init) : orReplies; }
    if (url === '/authoring/llm-log') return o.log ? o.log(init) : { status: 201, body: JSON.stringify({ logged: 'x', seq: 1 }) };
    if (url === '/forms') return o.forms ? o.forms() : { status: 200, body: JSON.stringify({ forms: [FORM] }) };
    if (url.startsWith('/authoring/concepts')) {
      if (o.concepts) return o.concepts(url);
      const q = decodeURIComponent(url.split('q=')[1] || ''); return { status: 200, body: JSON.stringify({ concepts: TERM.demo().search(q) }) };
    }
    if (url === '/authoring/relationships') {
      if (o.post) return o.post(init);
      try { const rel = RS.createRelationship(JSON.parse(init.body), { root, now: () => '2026-12-08T10:00:00.000Z' }); return { status: 201, body: JSON.stringify({ saved: 'relationships/drafts/' + rel.id + '.json', relationship: rel }) }; }
      catch (e) { if (e instanceof RS.RelationshipError) return { status: ['draft-exists', 'version-not-newer'].includes(e.code) ? 409 : 422, body: JSON.stringify({ error: { code: e.code, message: e.message, errors: e.errors } }) }; throw e; }
    }
    throw new Error('unexpected url ' + url);
  });
}
const rep = o => reply(o);
const orCalls = f => f.calls.filter(c => c.url.startsWith('https://')).length;
const posts = f => f.calls.filter(c => c.url === '/authoring/relationships').length;

async function proposeSuite(L) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-llm-rel-'));
  try {
    // prompt
    const msgs = L.buildProposeMessages(FORM);
    assert.deepStrictEqual(msgs.map(m => m.role), ['system', 'user']);
    assert.ok(msgs[1].content.includes('body-temperature') && msgs[1].content.includes('Body temperature') && msgs[1].content.includes('8310-5'));
    assert.ok(!/Patient|Bundle/.test(JSON.stringify(msgs)) && /nothing else/i.test(msgs[0].content) && /evidence/.test(msgs[0].content) && /never give an instruction/.test(msgs[0].content));
    assert.ok(!JSON.stringify(L.buildProposeMessages({ id: 'x', title: 'X', version: 1, contextConcepts: [5, null, 'a|b'] })).includes('null'), 'odd context entries are dropped');

    // reply parsing: one JSON object, nothing around it, every proposal well formed
    let p = L.parseProposalReply(JSON.stringify(GOODP)); assert.deepStrictEqual([p.ok, p.proposals.length, p.proposals[0].codes], [true, 1, ['386661006']]);
    assert.strictEqual(L.parseProposalReply('```json\n' + JSON.stringify(GOODP) + '\n```').ok, true, 'one fenced block is tolerated');
    const prop = (trigger, rationale) => ({ proposals: [{ trigger, rationale }] });
    const t1 = [{ code: '386661006' }];
    for (const [label, t, code] of [
      ['prose around', 'Here: ' + JSON.stringify(GOODP), 'not-json-only'], ['empty', '  ', 'empty-answer'], ['array', '[1]', 'not-json-only'], ['broken', '{"proposals": [}', 'bad-json'],
      ['no proposals', '{}', 'no-proposals'], ['empty list', '{"proposals":[]}', 'no-proposals'], ['six proposals', JSON.stringify({ proposals: Array(6).fill(GOODP.proposals[0]) }), 'too-many-proposals'],
      ['not objects', '{"proposals":[1]}', 'bad-proposal'], ['no trigger', JSON.stringify(prop(undefined, 'r')), 'bad-proposal'], ['empty trigger', JSON.stringify(prop([], 'r')), 'bad-proposal'],
      ['four triggers', JSON.stringify(prop([1, 2, 3, 4].map(n => ({ code: '38666100' + n })), 'r')), 'bad-proposal'], ['code not digits', JSON.stringify(prop([{ code: 'fever' }], 'r')), 'bad-proposal'],
      ['code is a number', JSON.stringify(prop([{ code: 386661006 }], 'r')), 'bad-proposal'], ['icd code', JSON.stringify(prop([{ code: 'R50.9' }], 'r')), 'bad-proposal'],
      ['no rationale', JSON.stringify(prop(t1)), 'bad-proposal'], ['blank rationale', JSON.stringify(prop(t1, '   ')), 'bad-proposal'], ['one bad among good', JSON.stringify({ proposals: [GOODP.proposals[0], { trigger: [], rationale: 'r' }] }), 'bad-proposal']
    ]) { p = L.parseProposalReply(t); assert.deepStrictEqual([label, p.ok, p.ok ? '' : p.error.code], [label, false, code]); }
    p = L.parseProposalReply(JSON.stringify(prop([{ code: ' 386661006 ' }, { code: '386661006' }], 'x'.repeat(2000)))); assert.deepStrictEqual([p.proposals[0].codes, p.proposals[0].rationale.length], [['386661006'], 900], 'codes trimmed and de-duplicated; rationale capped');

    // the spec: only codes and a rationale come from the model
    const smuggle = { proposals: [{ trigger: [{ code: '386661006', display: 'NOT FEVER' }], rationale: 'May be worth considering.', status: 'reviewed', origin: 'human', reviewedBy: 'Dr X', evidence: [{ type: 'guideline', ref: 'made up' }], id: 'evil', context: { setting: 'icu' }, checksum: 'sha256:x', type: 'next-form', when: { all: [] } }] };
    let f = prouter(rep(smuggle), root); let r = await L.proposeRelationships({ fetch: f, settings: S, form: FORM, createdBy: 'Tester' });
    assert.strictEqual(r.ok, true, JSON.stringify(r)); assert.strictEqual(r.items.length, 1); const sp = r.items[0].spec;
    assert.deepStrictEqual([sp.status, sp.origin, sp.type, sp.evidence, sp.context, sp.createdBy], ['proposed', 'llm', 'suggests-form', [], {}, 'Tester']);
    assert.ok(!('reviewedBy' in sp) && !('checksum' in sp) && !('when' in sp.trigger) && sp.id !== 'evil' && /^llm-body-temperature-/.test(sp.id), 'smuggled status, reviewer, evidence, id, context, type and when are ignored');
    assert.deepStrictEqual(sp.trigger.anyOf, [FEVER]); assert.deepStrictEqual(sp.form, { id: 'body-temperature', version: 1 });
    assert.ok(r.items[0].concepts[0].display === 'Fever' && !JSON.stringify(sp).includes('NOT FEVER'), "the model's own display is never used");
    assert.ok(sp.rationale.startsWith('LLM proposal, not reviewed: ') && sp.provenance.source.includes(MODEL) && /^[a-z0-9][a-z0-9-]{0,63}$/.test(sp.id));
    assert.strictEqual(posts(f), 0, 'proposing saves nothing'); assert.strictEqual(RS.listDrafts({ root }).length, 0);
    const long = L.makeProposalSpec('r', [{ system: 'http://snomed.info/sct', code: '1', display: 'D'.repeat(200) }], { id: 'f'.repeat(64), version: 3 }, 'T', MODEL); assert.ok(/^[a-z0-9][a-z0-9-]{0,63}$/.test(long.id), 'a long form id and display still give a valid id');

    // unknown codes are dropped, never guessed; the rest is kept
    f = prouter(rep({ proposals: [{ trigger: [{ code: '999999999' }], rationale: 'Made up concept.' }, GOODP.proposals[0], { trigger: [{ code: '386661006' }, { code: '888888888' }], rationale: 'One real, one not.' }] }), root);
    r = await L.proposeRelationships({ fetch: f, settings: S, form: FORM, createdBy: 'T' });
    assert.deepStrictEqual([r.ok, r.items.length, r.refused.length], [true, 1, 2]); assert.ok(/999999999/.test(r.refused[0].message) && /888888888/.test(r.refused[1].message), 'each dropped proposal says which code');
    f = prouter(rep({ proposals: [{ trigger: [{ code: '999999999' }], rationale: 'x' }] }), root); r = await L.proposeRelationships({ fetch: f, settings: S, form: FORM, createdBy: 'T' }); assert.deepStrictEqual([r.ok, r.items.length, r.refused.length], [true, 0, 1]);
    f = prouter(rep({ proposals: [GOODP.proposals[0], GOODP.proposals[0]] }), root); r = await L.proposeRelationships({ fetch: f, settings: S, form: FORM, createdBy: 'T' }); assert.deepStrictEqual([r.items.length, r.refused.length], [1, 1], 'a repeated proposal is dropped');
    f = prouter(rep(GOODP), root, { concepts: () => ({ status: 200, body: JSON.stringify({ concepts: [{ system: 'http://loinc.org', code: '386661006', display: 'Wrong system' }, { system: 'http://snomed.info/sct', code: '1111', display: 'Wrong code' }] }) }) });
    r = await L.proposeRelationships({ fetch: f, settings: S, form: FORM, createdBy: 'T' }); assert.strictEqual(r.items.length, 0, 'only an exact SNOMED CT match counts');

    // stops before any request, and each failure
    f = prouter(rep(GOODP), root);
    for (const [o, code] of [[{ form: null, createdBy: 'T' }, 'no-form'], [{ form: { id: 'Bad Id', title: 'x', version: 1 }, createdBy: 'T' }, 'no-form'], [{ form: Object.assign({}, FORM, { version: 0 }), createdBy: 'T' }, 'no-form'], [{ form: FORM, createdBy: ' ' }, 'created-by-required']]) {
      r = await L.proposeRelationships(Object.assign({ fetch: f, settings: S }, o)); assert.deepStrictEqual([r.ok, r.error.code], [false, code]);
    }
    assert.strictEqual(f.calls.length, 0, 'nothing is sent without a form and a named author');
    f = prouter(rep(GOODP), root); r = await L.proposeRelationships({ fetch: f, settings: { apiKey: '', model: MODEL }, form: FORM, createdBy: 'T' }); assert.deepStrictEqual([r.error.code, f.calls.length], ['no-key', 0]);
    f = prouter({ status: 401, body: '{}' }, root); r = await L.proposeRelationships({ fetch: f, settings: S, form: FORM, createdBy: 'T' }); assert.deepStrictEqual([r.error.code, f.calls.length], ['http-401', 1], 'no lookup after a model error');
    f = prouter(rep('Sure! ' + JSON.stringify(GOODP)), root); r = await L.proposeRelationships({ fetch: f, settings: S, form: FORM, createdBy: 'T' }); assert.deepStrictEqual([r.error.code, f.calls.length], ['not-json-only', 1], 'an unusable answer is not even looked up');
    r = await L.proposeRelationships({ fetch: prouter(rep(GOODP), root, { concepts: () => ({ status: 404, body: '{}' }) }), settings: S, form: FORM, createdBy: 'T' }); assert.strictEqual(r.error.code, 'authoring-off');
    r = await L.proposeRelationships({ fetch: prouter(rep(GOODP), root, { concepts: () => ({ status: 500, body: 'oops at /srv/x.js:1' }) }), settings: S, form: FORM, createdBy: 'T' }); assert.deepStrictEqual([r.error.code, r.error.message.includes('/srv')], ['lookup-failed', false]);
    r = await L.proposeRelationships({ fetch: prouter(rep(GOODP), root, { concepts: () => { throw new Error('down'); } }), settings: S, form: FORM, createdBy: 'T' }); assert.strictEqual(r.error.code, 'unreachable');

    // saving: only a bare LLM proposal; the real store and validator decide
    f = prouter(rep(GOODP), root); r = await L.proposeRelationships({ fetch: f, settings: S, form: FORM, createdBy: 'Tester' }); const spec = r.items[0].spec;
    for (const bad of [null, {}, Object.assign({}, spec, { status: 'reviewed' }), Object.assign({}, spec, { status: 'draft' }), Object.assign({}, spec, { reviewedBy: 'Dr X' }), Object.assign({}, spec, { origin: 'human' }), Object.assign({}, spec, { evidence: [{ type: 'other', ref: 'x' }] }), Object.assign({}, spec, { checksum: 'sha256:' + '0'.repeat(64) })]) {
      const g = prouter(rep(GOODP), root); const x = await L.saveProposal(g, bad); assert.deepStrictEqual([x.ok, x.error.code, g.calls.length], [false, 'not-a-proposal', 0]);
    }
    f = prouter(rep(GOODP), root); let x = await L.saveProposal(f, spec);
    assert.deepStrictEqual([x.ok, x.saved], [true, 'relationships/drafts/' + spec.id + '.json']); assert.deepStrictEqual([f.calls[0].url, f.calls[0].init.method], ['/authoring/relationships', 'POST']); assert.deepStrictEqual(JSON.parse(f.calls[0].init.body), spec);
    const saved = RS.readDraft(spec.id, { root }); assert.deepStrictEqual([saved.status, saved.origin, saved.evidence, 'reviewedBy' in saved, saved.createdBy], ['proposed', 'llm', [], false, 'Tester']);
    x = await L.saveProposal(f, spec); assert.deepStrictEqual([x.ok, x.error.code], [false, 'save-refused'], 'a second save of the same id is refused by the store');
    x = await L.saveProposal(prouter(rep(GOODP), root, { post: () => ({ status: 404, body: '{}' }) }), spec); assert.strictEqual(x.error.code, 'authoring-off');
    x = await L.saveProposal(prouter(rep(GOODP), root, { post: () => ({ status: 500, body: 'at /srv/x.js' }) }), spec); assert.deepStrictEqual([x.error.code, x.error.message.includes('/srv')], ['save-failed', false]);
    x = await L.saveProposal(prouter(rep(GOODP), root, { post: () => { throw new Error('down'); } }), spec); assert.strictEqual(x.error.code, 'unreachable');

    // the gate (real store): a saved LLM proposal cannot be reviewed without a named human reviewer, evidence and context, and never by its own author
    const now = () => '2026-12-08T11:00:00.000Z', ev = [{ type: 'guideline', ref: 'synthetic test reference' }], ctx = { setting: 'outpatient (synthetic test)' };
    const must = (label, fn, re) => { assert.throws(fn, e => e instanceof RS.RelationshipError && re.test(e.code + ' ' + e.message + ' ' + JSON.stringify(e.errors || '')), label); };
    must('no reviewer', () => RS.promoteToReviewed(spec.id, { evidence: ev, context: ctx, root, now }), /reviewedBy|name/i);
    must('blank reviewer', () => RS.promoteToReviewed(spec.id, { reviewedBy: '  ', evidence: ev, context: ctx, root, now }), /reviewedBy|name/i);
    must('no evidence', () => RS.promoteToReviewed(spec.id, { reviewedBy: 'Dr Reviewer', context: ctx, root, now }), /evidence-required/);
    must('no context', () => RS.promoteToReviewed(spec.id, { reviewedBy: 'Dr Reviewer', evidence: ev, root, now }), /context-required/);
    must('self review', () => RS.promoteToReviewed(spec.id, { reviewedBy: 'Tester', evidence: ev, context: ctx, root, now }), /llm-self-review/);
    assert.deepStrictEqual(RS.listReleasable({ root }), [], 'a proposed LLM relationship is never releasable'); assert.strictEqual(RS.isReleasable(RS.readDraft(spec.id, { root })).ok, false);
    assert.strictEqual(RS.readDraft(spec.id, { root }).status, 'proposed', 'every refused review left it proposed');
    const done = RS.promoteToReviewed(spec.id, { reviewedBy: 'Dr Reviewer', evidence: ev, context: ctx, root, now });
    assert.deepStrictEqual([done.status, done.origin, done.reviewedBy], ['reviewed', 'llm', 'Dr Reviewer'], 'a different named human with evidence and context can review it (the gate is not over-strict)');

    // page wiring
    const mk = () => { const els = {}; for (const id of ['p-form', 'p-by', 'p-go', 'p-status', 'p-errors', 'p-list']) els[id] = fakeEl(id); return { els, getElementById: id => els[id] || null, createElement: () => fakeEl('new') }; };
    let doc = mk(), st = fakeStorage(); L.saveSettings(st, S);
    f = prouter(rep(GOODP), root); let app = L.createProposeApp({ doc, fetch: f, storage: st });
    assert.strictEqual(app.start(), true); assert.strictEqual(L.createProposeApp({ doc: { getElementById: () => null }, fetch: f, storage: st }).start(), false, 'a page without the panel does nothing');
    await app.loadForms(); assert.strictEqual(doc.els['p-form'].children.length, 1); assert.ok(doc.els['p-form'].children[0].textContent.includes('body-temperature'));
    doc.els['p-form'].value = 'body-temperature';
    await click(doc, 'p-go'); assert.ok(/Enter your name/.test(doc.els['p-status'].textContent) && doc.els['p-status'].classList.contains('err') && orCalls(f) === 0, 'no name, no model call');
    doc.els['p-by'].value = 'Pia'; await click(doc, 'p-go');
    assert.strictEqual(doc.els['p-list'].children.length, 1); const li = doc.els['p-list'].children[0], pre = li.children.find(c => c.children !== undefined && /origin/.test(c.textContent));
    assert.ok(pre && JSON.parse(pre.textContent).origin === 'llm' && JSON.parse(pre.textContent).status === 'proposed' && /Nothing is saved/.test(doc.els['p-status'].textContent), 'proposing shows a preview and saves nothing');
    assert.strictEqual(posts(f), 0);
    const btn = li.children.find(c => c.listeners && c.listeners.click); await Promise.all(btn.listeners.click.map(g => g()));
    assert.ok(/Saved relationships\/drafts\/llm-body-temperature-fever\.json \(origin llm, proposed, not reviewed\)/.test(doc.els['p-status'].textContent) && posts(f) === 1 && btn.disabled === true);
    // a refused proposal's reasons are shown and the button comes back
    f = prouter(rep(GOODP), root); app = L.createProposeApp({ doc: (doc = mk()), fetch: f, storage: st }); app.start(); await app.loadForms(); doc.els['p-form'].value = 'body-temperature'; doc.els['p-by'].value = 'Pia'; await click(doc, 'p-go');
    const b2 = doc.els['p-list'].children[0].children.find(c => c.listeners && c.listeners.click); await Promise.all(b2.listeners.click.map(g => g()));
    assert.ok(/was not saved/.test(doc.els['p-status'].textContent) && b2.disabled === false, 'the draft from the first run already exists in this temp store: refused, button re-enabled');
    // dropped proposals are listed
    f = prouter(rep({ proposals: [{ trigger: [{ code: '999999999' }], rationale: 'x' }] }), root); app = L.createProposeApp({ doc: (doc = mk()), fetch: f, storage: st }); app.start(); await app.loadForms(); doc.els['p-form'].value = 'body-temperature'; doc.els['p-by'].value = 'Pia'; await click(doc, 'p-go');
    assert.ok(/No proposal could be used/.test(doc.els['p-status'].textContent) && doc.els['p-errors'].children.length === 1 && doc.els['p-list'].children.length === 0);
    // authoring off, forms list failing, stale answer
    app = L.createProposeApp({ doc: (doc = mk()), fetch: prouter(rep(GOODP), root, { forms: () => ({ status: 500, body: '{}' }) }), storage: st }); app.start(); await app.loadForms(); assert.ok(/could not be loaded/.test(doc.els['p-status'].textContent));
    let release; const gate = new Promise(r2 => { release = r2; }); const other = { proposals: [{ trigger: [{ code: '44054006' }], rationale: 'Second answer.' }] };
    f = prouter(i => (i === 0 ? gate.then(() => rep(GOODP)) : rep(other)), root); app = L.createProposeApp({ doc: (doc = mk()), fetch: f, storage: st }); app.start(); await app.loadForms(); doc.els['p-form'].value = 'body-temperature'; doc.els['p-by'].value = 'Pia';
    const g1 = click(doc, 'p-go'), g2 = click(doc, 'p-go'); await g2; assert.ok(doc.els['p-list'].children[0].textContent.includes('Diabetes'));
    release(); await g1; assert.strictEqual(doc.els['p-list'].children.length, 1); assert.ok(doc.els['p-list'].children[0].textContent.includes('Diabetes'), 'a stale proposal answer is dropped');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// ---- T-102: every model call is logged before its answer is used
async function logSuite(L) {
  const logs = f => f.calls.filter(c => c.url === '/authoring/llm-log');
  const order = f => f.calls.map(c => c.url.startsWith('https://') ? 'model' : c.url.split('?')[0]);
  const log = L.makeLogger;
  // a draft: one line with the exact prompt and the raw reply, before the build check
  let f = router(reply(GOOD)); let r = await L.draftForm({ fetch: f, log: log(f), settings: S, concept: CONCEPT, createdBy: 'Tester' });
  assert.strictEqual(r.ok, true); assert.deepStrictEqual(order(f), ['model', '/authoring/llm-log', '/authoring/build'], 'logged between the model answer and its use');
  let e = JSON.parse(logs(f)[0].init.body);
  assert.deepStrictEqual([e.kind, e.model, e.subject, e.createdBy, e.reply], ['form-draft', MODEL, 'http://loinc.org|8310-5', 'Tester', JSON.stringify(GOOD)]);
  assert.deepStrictEqual(e.messages, L.buildDraftMessages(CONCEPT), 'the logged prompt is the prompt that was sent');
  assert.deepStrictEqual(JSON.parse(f.calls[0].init.body).messages, e.messages); assert.ok(!JSON.stringify(e).includes(KEY), 'the key is never in a log entry');
  assert.deepStrictEqual([logs(f)[0].init.method, logs(f)[0].init.headers['Content-Type']], ['POST', 'application/json']);
  // a refused answer (prose) is logged too, and not used
  f = router(reply('Here you go: ' + JSON.stringify(GOOD))); r = await L.draftForm({ fetch: f, log: log(f), settings: S, concept: CONCEPT, createdBy: 'T' });
  assert.deepStrictEqual([r.ok, r.error.code, logs(f).length, order(f)], [false, 'not-json-only', 1, ['model', '/authoring/llm-log']]); assert.ok(JSON.parse(logs(f)[0].init.body).reply.startsWith('Here you go'));
  // no model answer = nothing to log; no name = no call at all
  f = router({ status: 401, body: '{}' }); r = await L.draftForm({ fetch: f, log: log(f), settings: S, concept: CONCEPT, createdBy: 'T' }); assert.deepStrictEqual([r.error.code, logs(f).length], ['http-401', 0]);
  f = router(reply(GOOD)); await L.draftForm({ fetch: f, log: log(f), settings: S, concept: CONCEPT, createdBy: ' ' }); assert.strictEqual(f.calls.length, 0);
  // logging fails: the answer is not used (no build call, no form)
  for (const [label, o, code] of [['server 500', { log: () => ({ status: 500, body: 'oops at /srv/x.js' }) }, 'log-failed'], ['422', { log: () => ({ status: 422, body: '{}' }) }, 'log-failed'], ['unreachable', { log: () => { throw new Error('down'); } }, 'log-failed'], ['authoring off', { log: () => ({ status: 404, body: '{}' }) }, 'authoring-off']]) {
    f = router(reply(GOOD), o); r = await L.draftForm({ fetch: f, log: log(f), settings: S, concept: CONCEPT, createdBy: 'T' });
    assert.deepStrictEqual([label, r.ok, r.error.code, f.calls.some(c => c.url === '/authoring/build'), r.error.message.includes('/srv')], [label, false, code, false, false]);
  }
  // relationship proposals: same rule
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-llm-log-'));
  try {
    f = prouter(rep(GOODP), root); r = await L.proposeRelationships({ fetch: f, log: log(f), settings: S, form: FORM, createdBy: 'Tester' });
    assert.strictEqual(r.ok, true); assert.deepStrictEqual(order(f).slice(0, 3), ['model', '/authoring/llm-log', '/authoring/concepts'], 'logged before any code is looked up');
    e = JSON.parse(logs(f)[0].init.body); assert.deepStrictEqual([e.kind, e.subject, e.createdBy, e.reply, e.model], ['relationship-proposal', 'body-temperature', 'Tester', JSON.stringify(GOODP), MODEL]); assert.deepStrictEqual(e.messages, L.buildProposeMessages(FORM));
    f = prouter(rep('Sure! ' + JSON.stringify(GOODP)), root); r = await L.proposeRelationships({ fetch: f, log: log(f), settings: S, form: FORM, createdBy: 'T' }); assert.deepStrictEqual([r.error.code, logs(f).length], ['not-json-only', 1], 'a refused answer is logged');
    f = prouter(rep(GOODP), root, { log: () => ({ status: 500, body: '{}' }) }); r = await L.proposeRelationships({ fetch: f, log: log(f), settings: S, form: FORM, createdBy: 'T' });
    assert.deepStrictEqual([r.ok, r.error.code, f.calls.some(c => c.url.startsWith('/authoring/concepts'))], [false, 'log-failed', false], 'no log, no use');
    // the apps always log
    const mk = () => { const els = {}; for (const id of ['p-form', 'p-by', 'p-go', 'p-status', 'p-errors', 'p-list']) els[id] = fakeEl(id); return { els, getElementById: id => els[id] || null, createElement: () => fakeEl('new') }; };
    const st = fakeStorage(); L.saveSettings(st, S); let doc = mk(); f = prouter(rep(GOODP), root); const app = L.createProposeApp({ doc, fetch: f, storage: st }); app.start(); await app.loadForms(); doc.els['p-form'].value = 'body-temperature'; doc.els['p-by'].value = 'Pia'; await click(doc, 'p-go');
    assert.strictEqual(logs(f).length, 1, 'the proposal page logs its call'); assert.strictEqual(doc.els['p-list'].children.length, 1);
    f = prouter(rep(GOODP), root, { log: () => ({ status: 500, body: '{}' }) }); doc = mk(); const app2 = L.createProposeApp({ doc, fetch: f, storage: st }); app2.start(); await app2.loadForms(); doc.els['p-form'].value = 'body-temperature'; doc.els['p-by'].value = 'Pia'; await click(doc, 'p-go');
    assert.ok(/could not be logged/.test(doc.els['p-status'].textContent) && doc.els['p-list'].children.length === 0, 'a failed log shows a message and no proposal');
    let d = fakeDoc(true); f = router(reply(GOOD)); const dapp = L.createDraftApp({ doc: d, fetch: f, storage: st }); dapp.start();
    d.els['d-q'].value = 'temperature'; await click(d, 'd-search'); await Promise.all(d.els['d-results'].children[0].children[0].listeners.click.map(g => g())); d.els['d-by'].value = 'T'; await click(d, 'd-go');
    assert.strictEqual(logs(f).length, 1, 'the draft page logs its call');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function mustFail(label, src, which) {   // a deliberately broken copy of llm.js: the suite must reject it
  return (which || suite)(loadFrom(src)).then(() => { throw new Error('mutation not caught: ' + label); }, e => { if (/mutation not caught/.test(e.message)) throw e; });
}

async function selftest() {
  const src = fs.readFileSync(LLM_PATH, 'utf8'), html = fs.readFileSync(path.join(ROOT, 'ui', 'llm.html'), 'utf8'), code = stripComments(src);

  // 1. static rules
  for (const bad of ['innerHTML', 'eval(', 'new Function', 'document.write', 'document.cookie', 'sessionStorage', 'XMLHttpRequest', 'WebSocket', 'import(', 'insertAdjacentHTML'])
    assert.ok(!code.includes(bad), 'llm.js must not contain ' + bad);
  assert.deepStrictEqual(code.match(/https?:\/\/[^\s'"]+/g), ['https://openrouter.ai/api/v1/chat/completions'], 'the only URL in llm.js is the OpenRouter endpoint');
  assert.strictEqual((code.match(/localStorage/g) || []).length, 1, 'localStorage is reached in one place (the browser entry)');
  assert.ok(!/(^|[^.\w])fetch\(/.test(code), 'every request goes through the injected fetch');
  assert.ok(!/\bBundle\b|QuestionnaireResponse|Patient/.test(code), 'the AI page has no code that reads patient records');
  assert.ok(!/https?:\/\//.test(html) && !/\son\w+=/.test(html) && !html.includes('innerHTML'), 'no external URL or inline handler in the page');
  assert.deepStrictEqual(html.match(/<script[^>]*>/g), ['<script src="/ui/llm.js">'], 'exactly one script, our own');
  assert.ok(html.includes('Not for clinical use') && html.includes('type="password"') && html.includes('role="status"'));
  const lines = html.match(/<(?:input|button)[^>]*id="llm-[a-z]+"[^>]*>/g) || []; assert.strictEqual(lines.length, 5, 'two inputs and three buttons');

  for (const id of ['p-form', 'p-by', 'p-go', 'p-status', 'p-errors', 'p-list']) assert.ok(html.includes('id="' + id + '"'), 'llm.html has ' + id);
  assert.ok(/Propose relationships with AI/.test(html) && /no evidence and no reviewer/.test(html), 'the panel says what a proposal is');

  // 2. behaviour
  await suite(loadFrom(src));
  await draftSuite(loadFrom(src));
  await proposeSuite(loadFrom(src));
  await logSuite(loadFrom(src));

  // 3. server: the AI page alone may call OpenRouter; every other page keeps the locked CSP
  const { start, UI_CSP, LLM_CSP, UI_FILES } = require('../server/app');
  assert.ok(Object.prototype.hasOwnProperty.call(UI_FILES, 'llm.html') && Object.prototype.hasOwnProperty.call(UI_FILES, 'llm.js'));
  assert.strictEqual(LLM_CSP, UI_CSP.replace("connect-src 'self'", "connect-src 'self' https://openrouter.ai"));
  assert.ok(LLM_CSP.includes("connect-src 'self' https://openrouter.ai;") && LLM_CSP.includes("script-src 'self';") && !/unsafe-eval|script-src[^;]*https/.test(LLM_CSP), 'only connect-src is wider');
  assert.deepStrictEqual(LLM_CSP.match(/https?:\/\/[^\s;]+/g), ['https://openrouter.ai']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-llm-'));
  const srv = await start({ root, port: 0 });
  const get = (p, method) => fetch(`http://127.0.0.1:${srv.address().port}${p}`, { method: method || 'GET' });
  try {
    let r = await get('/ui/llm.html'); assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-security-policy'), LLM_CSP); assert.ok(r.headers.get('content-type').startsWith('text/html')); assert.strictEqual(await r.text(), html);
    r = await get('/ui/llm.js'); assert.strictEqual(r.status, 200); assert.strictEqual(r.headers.get('content-security-policy'), UI_CSP, 'the script file keeps the locked CSP'); assert.strictEqual(await r.text(), src);
    for (const n of ['fill.html', 'fill.js', 'renderer.js', 'builder.html', 'builder.js', 'mapper.html', 'mapper.js']) { r = await get('/ui/' + n); assert.strictEqual(r.status, 200, n); assert.strictEqual(r.headers.get('content-security-policy'), UI_CSP, n + ' stays locked down'); await r.text(); }
    for (const p of ['/ui/LLM.html', '/ui/llm.html/', '/ui/llm.json']) { r = await get(p); assert.strictEqual(r.status, 404, p); await r.text(); }
    r = await get('/ui/llm.html', 'POST'); assert.strictEqual(r.status, 405); assert.strictEqual(r.headers.get('allow'), 'GET'); await r.text();
    r = await get('/health'); assert.strictEqual(r.headers.get('content-security-policy'), "default-src 'none'", 'API answers keep their own policy'); await r.text();
    assert.deepStrictEqual(fs.readdirSync(root), [], 'serving the page writes nothing');
  } finally { srv.close(); srv.closeAllConnections(); fs.rmSync(root, { recursive: true, force: true }); }
  const serverCode = stripComments(fs.readFileSync(path.join(ROOT, 'src', 'server', 'app.js'), 'utf8'));
  assert.strictEqual((serverCode.match(/openrouter/gi) || []).length, 1, 'the server mentions OpenRouter once: the CSP line');
  assert.ok(!/apiKey|api_key|OPENROUTER_/.test(serverCode), 'the server has no key handling');

  // 4. deliberately broken copies must be caught
  const once = (s, a) => { assert.strictEqual(s.split(a).length - 1, 1, 'anchor must occur once: ' + a); return a; };
  const muts = [
    ['Authorization header dropped', "Authorization: 'Bearer ' + key, ", ''],
    ['empty key overwrites the saved key', 'if (key) storage.setItem(KEY_NAME, key);', 'storage.setItem(KEY_NAME, key);'],
    ['the description shows the key', "keyLast4: k.length >= 12 ? k.slice(-4) : ''", 'keyLast4: k'],
    ['any model text accepted', "function cleanModel(v) { var m = text(v); return m && MODEL_RE.test(m) ? m : ''; }", 'function cleanModel(v) { return text(v); }'],
    ['stale answer shown', 'if (mine !== token) return;', ''],
    ['typed key stays in the field', "el('llm-key').value = '';   // the typed key does not stay on the page", ''],
    ['refused save still writes the model', "if (!c.ok) return { ok: false, code: 'bad-settings', errors: c.errors };", "if (!c.ok) { try { if (cleanModel(input && input.model)) storage.setItem(MODEL_NAME, cleanModel(input.model)); } catch (e) {} return { ok: false, code: 'bad-settings', errors: c.errors }; }"]
  ];
  for (const [label, from, to] of muts) await mustFail(label, src.replace(once(src, from), () => to));
  const dmuts = [
    ['origin llm not set', "origin: 'llm',\n      source:", "source:"],
    ['prose around the JSON accepted', "if (s.charAt(0) !== '{' || s.charAt(s.length - 1) !== '}') return bad('not-json-only', 'The model answer was not a single JSON object, so nothing was used.');\n    var o;\n    try { o = JSON.parse(s); } catch (e) { return bad('bad-json', 'The model answer was not valid JSON, so nothing was used.'); }\n    if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.items)", "if (false) return bad('not-json-only', 'The model answer was not a single JSON object, so nothing was used.');\n    var o;\n    try { o = JSON.parse(s); } catch (e) { return bad('bad-json', 'The model answer was not valid JSON, so nothing was used.'); }\n    if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.items)"],
    ['a non-llm form is accepted', "if (j.form.origin !== 'llm' || j.form.status !== 'draft') return", "if (false) return"],
    ['no author needed', "if (!trim(opt.createdBy)) return Promise.resolve(bad('created-by-required', 'Enter your name first: a draft", "if (false) return Promise.resolve(bad('created-by-required', 'Enter your name first: a draft"],
    ['a stale draft answer is shown', "if (mine !== dtoken) return;   // a newer draft click wins", "// stale guard off"],
    ['any form can be saved', "form.origin !== 'llm' || form.status !== 'draft') return Promise.resolve(bad('not-a-draft'", "false) return Promise.resolve(bad('not-a-draft'"],
    ['the model may set the status', "id: slug(concept.display), title: title,", "id: slug(concept.display), status: draft.status, title: title,"]
  ];
  for (const [label, from, to] of dmuts) await mustFail(label, src.replace(once(src, from), () => to), draftSuite);
  const pmuts = [
    ['proposal origin not llm', "id: id, status: 'proposed', origin: 'llm',", "id: id, status: 'proposed', origin: 'human',"],
    ['evidence invented', "context: {}, rationale: ('LLM proposal, not reviewed: ' + rationale).slice(0, 1000), evidence: [],", "context: {}, rationale: ('LLM proposal, not reviewed: ' + rationale).slice(0, 1000), evidence: [{ type: 'other', ref: 'model said so' }],"],
    ['prose around the JSON accepted', "if (s.charAt(0) !== '{' || s.charAt(s.length - 1) !== '}') return bad('not-json-only', 'The model answer was not a single JSON object, so nothing was used.');\n    var o;\n    try { o = JSON.parse(s); } catch (e) { return bad('bad-json', 'The model answer was not valid JSON, so nothing was used.'); }\n    if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.proposals)", "var o;\n    try { o = JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)); } catch (e) { return bad('bad-json', 'x'); }\n    if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.proposals)"],
    ['code not checked against the terminology', "if (!c) { refused.push({ proposal: i + 1, code: code, message:", "if (false) { refused.push({ proposal: i + 1, code: code, message:"],
    ['model display used', "var tail = slug(concepts.map(function (c) { return c.display; }).join(' '))", "var tail = slug('model')"],
    ['any code text accepted', "!CODE_RE.test(c.code.trim())", "false"],
    ['no author needed', "if (!trim(opt.createdBy)) return Promise.resolve(bad('created-by-required', 'Enter your name first: a proposal", "if (false) return Promise.resolve(bad('created-by-required', 'Enter your name first: a proposal"],
    ['a reviewed relationship can be saved', "spec.origin === 'llm' && spec.status === 'proposed' &&", "true &&"],
    ['a stale proposal answer is shown', "if (mine !== ptoken) return;   // a newer click wins; an old answer is dropped", "// stale guard off"],
    ['the model may set the status', "id: id, status: 'proposed', origin:", "id: id, status: 'reviewed', origin:"]
  ];
  for (const [label, from, to] of pmuts) await mustFail(label, src.replace(once(src, from), () => to), proposeSuite);
  const lmuts = [
    ['draft not logged', "return logCall(opt, 'form-draft', opt.concept.system + '|' + opt.concept.code, buildDraftMessages(opt.concept), r.text).then(function (l) { return l.ok ? r : l; });", "return r;"],
    ['draft log failure ignored', "buildDraftMessages(opt.concept), r.text).then(function (l) { return l.ok ? r : l; });", "buildDraftMessages(opt.concept), r.text).then(function () { return r; });"],
    ['proposal not logged', "return logCall(opt, 'relationship-proposal', opt.form.id, buildProposeMessages(opt.form), r.text).then(function (l) { return l.ok ? r : l; });", "return r;"],
    ['proposal log failure ignored', "buildProposeMessages(opt.form), r.text).then(function (l) { return l.ok ? r : l; });", "buildProposeMessages(opt.form), r.text).then(function () { return r; });"],
    ['draft app does not log', "return draftForm({ fetch: fetchFn, log: makeLogger(fetchFn), settings:", "return draftForm({ fetch: fetchFn, settings:"],
    ['proposal app does not log', "return proposeRelationships({ fetch: fetchFn, log: makeLogger(fetchFn), settings:", "return proposeRelationships({ fetch: fetchFn, settings:"],
    ['logged reply is not the raw reply', "createdBy: trim(opt.createdBy), messages: msgs, reply: reply }", "createdBy: trim(opt.createdBy), messages: msgs, reply: reply.trim().slice(0, 20) }"],
    ['any status counts as logged', "if (res.status === 201) return { ok: true };", "return { ok: true };"]
  ];
  for (const [label, from, to] of lmuts) await mustFail(label, src.replace(once(src, from), () => to), logSuite);
  console.log('llm-check selftest OK');
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });
  else console.log('usage: node src/ui/llm-check.js --selftest');
}

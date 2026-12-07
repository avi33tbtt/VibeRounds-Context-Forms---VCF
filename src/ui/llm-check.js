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

function fakeDoc() {
  const els = {};
  for (const id of ['llm-key', 'llm-model', 'llm-save', 'llm-test', 'llm-clear', 'llm-summary', 'llm-status']) {
    const set = new Set();
    els[id] = { id, value: '', textContent: '', listeners: {}, classList: { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c) }, addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); } };
  }
  return { els, getElementById: id => els[id] || null, get cookie() { throw new Error('document.cookie touched'); }, get localStorage() { throw new Error('document.localStorage touched'); }, get sessionStorage() { throw new Error('sessionStorage touched'); } };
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

function mustFail(label, src) {   // a deliberately broken copy of llm.js: the suite must reject it
  return suite(loadFrom(src)).then(() => { throw new Error('mutation not caught: ' + label); }, e => { if (/mutation not caught/.test(e.message)) throw e; });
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

  // 2. behaviour
  await suite(loadFrom(src));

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
  console.log('llm-check selftest OK');
}

if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });
  else console.log('usage: node src/ui/llm-check.js --selftest');
}

/* VCF AI settings (T-100a). Plain browser JS; also require-able for tests.
 * The OpenRouter key and model are kept in THIS browser (localStorage) and the browser calls OpenRouter directly.
 * The VCF server never sees the key and has no LLM code. Nothing from a patient file is ever sent: only text typed on this page.
 *   cleanKey / cleanModel / checkSettings   validate what was typed
 *   loadSettings / saveSettings / clearSettings(storage)   storage is passed in (the browser's localStorage, or a fake in tests)
 *   describeSettings(settings)   what the page may show (last 4 characters of a long key, never the key)
 *   askModel({ fetch, settings, messages, timeoutMs?, maxTokens? })   one request to OpenRouter -> { ok, text } or { ok:false, error:{code,message} }
 *   testConnection({ fetch, settings })
 *   createLlmApp({ doc, fetch, storage }).start()
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else {
    root.VCFLlm = factory();
    if (root.document && root.document.getElementById) {
      var store = null;
      try { store = root.localStorage || null; } catch (e) { store = null; }   // a browser can refuse storage
      root.VCFLlm.createLlmApp({ doc: root.document, fetch: root.fetch.bind(root), storage: store }).start();
    }
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var OR_URL = 'https://openrouter.ai/api/v1/chat/completions';
  var KEY_NAME = 'vcf.llm.apiKey', MODEL_NAME = 'vcf.llm.model';
  var KEY_RE = /^[\x21-\x7e]{8,500}$/;                  // printable, no spaces
  var MODEL_RE = /^[A-Za-z0-9._:\/-]{3,100}$/;          // openrouter.ai/models slug, e.g. provider/model or provider/model:free
  var HTTP_MSG = {
    400: 'OpenRouter refused the request (400): check the model slug',
    401: 'Unauthorized: OpenRouter rejected the API key',
    402: 'Payment required: the OpenRouter account has no credits for this model',
    403: 'Forbidden: this key may not use this model',
    404: 'Model not found: check the model slug on openrouter.ai/models',
    408: 'OpenRouter timed out',
    429: 'Rate limited by OpenRouter (free models are limited more strictly): try again in a minute'
  };

  function text(v) { return typeof v === 'string' ? v.trim() : ''; }
  function cleanKey(v) { var k = text(v); return k && KEY_RE.test(k) ? k : ''; }
  function cleanModel(v) { var m = text(v); return m && MODEL_RE.test(m) ? m : ''; }

  // What was typed -> { ok, errors[] }. An empty field is allowed here (it means "keep the saved one"); a non-empty bad one is an error.
  function checkSettings(input) {
    var errors = [], i = input || {};
    if (i.apiKey !== undefined && i.apiKey !== null && i.apiKey !== '') {
      if (typeof i.apiKey !== 'string' || !cleanKey(i.apiKey)) errors.push('The API key must be 8 to 500 printable characters with no spaces.');
    }
    if (i.model !== undefined && i.model !== null && i.model !== '') {
      if (typeof i.model !== 'string' || !cleanModel(i.model)) errors.push('The model must look like provider/model-name (openrouter.ai/models).');
    }
    return { ok: errors.length === 0, errors: errors };
  }

  function loadSettings(storage) {
    var out = { apiKey: '', model: '' };
    if (!storage) return out;
    try { out.apiKey = cleanKey(storage.getItem(KEY_NAME) || ''); out.model = cleanModel(storage.getItem(MODEL_NAME) || ''); } catch (e) { /* unreadable storage = nothing saved */ }
    return out;
  }

  // An empty key keeps the saved key; an empty model keeps the saved model. Nothing is written unless everything typed is valid.
  function saveSettings(storage, input) {
    var c = checkSettings(input);
    if (!c.ok) return { ok: false, code: 'bad-settings', errors: c.errors };
    if (!storage) return { ok: false, code: 'no-storage', errors: ['This browser does not allow saving here, so the key cannot be kept.'] };
    var key = cleanKey(input && input.apiKey), model = cleanModel(input && input.model);
    if (!key && !model) return { ok: false, code: 'nothing-to-save', errors: ['Enter a model, an API key, or both.'] };
    try {
      if (key) storage.setItem(KEY_NAME, key);
      if (model) storage.setItem(MODEL_NAME, model);
    } catch (e) { return { ok: false, code: 'no-storage', errors: ['This browser did not allow saving, so the key cannot be kept.'] }; }
    return { ok: true, settings: loadSettings(storage) };
  }

  function clearSettings(storage) {
    if (!storage) return { ok: true };
    try { storage.removeItem(KEY_NAME); storage.removeItem(MODEL_NAME); } catch (e) { return { ok: false, code: 'no-storage' }; }
    return { ok: true };
  }

  function describeSettings(s) {
    var k = s && typeof s.apiKey === 'string' ? s.apiKey : '', m = s && typeof s.model === 'string' ? s.model : '';
    return { hasKey: !!k, keyLast4: k.length >= 12 ? k.slice(-4) : '', model: m };
  }

  function fail(code, message) { return { ok: false, error: { code: code, message: message } }; }
  function scrub(msg, key) { var s = String(msg); return key ? s.split(key).join('[key hidden]') : s; }

  // One chat completion. Never throws. The key is only ever in the Authorization header; no message returned here contains it.
  function askModel(o) {
    var opt = o || {}, s = opt.settings || {}, key = typeof s.apiKey === 'string' ? s.apiKey : '', model = typeof s.model === 'string' ? s.model : '';
    if (typeof opt.fetch !== 'function') return Promise.resolve(fail('no-fetch', 'This page cannot make requests.'));
    if (!cleanKey(key)) return Promise.resolve(fail('no-key', 'No API key saved: save one in "AI settings (OpenRouter)" first.'));
    if (!cleanModel(model)) return Promise.resolve(fail('no-model', 'No model saved: save a model slug in "AI settings (OpenRouter)" first.'));
    var msgs = opt.messages;
    if (!Array.isArray(msgs) || !msgs.length || !msgs.every(function (m) { return m && (m.role === 'system' || m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content; }))
      return Promise.resolve(fail('bad-messages', 'The request had no usable messages.'));
    var timeoutMs = typeof opt.timeoutMs === 'number' && opt.timeoutMs > 0 ? opt.timeoutMs : 60000;
    var maxTokens = typeof opt.maxTokens === 'number' && opt.maxTokens > 0 ? Math.floor(opt.maxTokens) : 1500;
    var ctl = typeof AbortController === 'function' ? new AbortController() : null, timedOut = false, timer = null;
    var init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, 'X-Title': 'VCF (prototype)' },
      body: JSON.stringify({ model: model, messages: msgs, max_tokens: maxTokens, temperature: 0 })
    };
    if (ctl) init.signal = ctl.signal;
    var timeout = new Promise(function (resolve) {
      timer = setTimeout(function () { timedOut = true; if (ctl) { try { ctl.abort(); } catch (e) { /* already done */ } } resolve(fail('timeout', 'No answer from OpenRouter within ' + Math.round(timeoutMs / 1000) + ' seconds.')); }, timeoutMs);
    });
    var call = Promise.resolve().then(function () { return opt.fetch(OR_URL, init); }).then(function (res) {
      if (!res || typeof res.status !== 'number') return fail('network', 'Cannot reach OpenRouter.');
      if (!res.ok) return fail('http-' + res.status, HTTP_MSG[res.status] || ('OpenRouter returned HTTP ' + res.status + '.'));
      return res.text().then(function (body) {
        var j;
        try { j = JSON.parse(body); } catch (e) { return fail('bad-answer', 'OpenRouter sent an answer that is not JSON.'); }
        var c = j && Array.isArray(j.choices) && j.choices[0] && j.choices[0].message;
        var t = c && typeof c.content === 'string' ? c.content : '';
        if (!t.trim()) return fail('empty-answer', 'The model sent an empty answer.');
        return { ok: true, text: t };
      });
    }).catch(function () { return timedOut ? fail('timeout', 'No answer from OpenRouter within ' + Math.round(timeoutMs / 1000) + ' seconds.') : fail('network', 'Cannot reach OpenRouter.'); });
    return Promise.race([call, timeout]).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) r.error.message = scrub(r.error.message, key);
      return r;
    });
  }

  function testConnection(o) {
    var opt = o || {};
    return askModel({ fetch: opt.fetch, settings: opt.settings, timeoutMs: opt.timeoutMs, maxTokens: 8, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] }).then(function (r) {
      return r.ok ? { ok: true, message: 'Connected. The model answered.' } : r;
    });
  }

  function createLlmApp(o) {
    var doc = o.doc, fetchFn = o.fetch, storage = o.storage === undefined ? null : o.storage, token = 0;
    function el(id) { return doc.getElementById(id); }
    function say(msg, bad) { var s = el('llm-status'); if (s) { s.textContent = msg; if (s.classList) { if (bad) s.classList.add('err'); else s.classList.remove('err'); } } }
    function showSummary() {
      var d = describeSettings(loadSettings(storage)), s = el('llm-summary');
      if (!s) return d;
      s.textContent = (d.hasKey ? 'Key saved in this browser' + (d.keyLast4 ? ' (ends in ' + d.keyLast4 + ')' : '') : 'No key saved') + '. ' + (d.model ? 'Model: ' + d.model + '.' : 'No model saved.');
      return d;
    }
    function onSave() {
      token++;
      var r = saveSettings(storage, { apiKey: el('llm-key').value, model: el('llm-model').value });
      if (!r.ok) { say(r.errors.join(' '), true); return; }
      el('llm-key').value = '';   // the typed key does not stay on the page
      showSummary(); say('Saved in this browser only. The VCF server never receives it.', false);
    }
    function onClear() {
      token++;
      var r = clearSettings(storage); el('llm-key').value = ''; el('llm-model').value = '';
      showSummary();
      if (!r.ok) say('This browser did not allow removing the saved values.', true); else say('Removed from this browser.', false);
    }
    function onTest() {
      var mine = ++token, s = loadSettings(storage);
      say('Testing the connection…', false);
      return testConnection({ fetch: fetchFn, settings: s }).then(function (r) {
        if (mine !== token) return;                      // a newer click wins; an old answer is dropped
        if (r.ok) say(r.message, false); else say(r.error.message, true);
      });
    }
    function start() {
      var k = el('llm-key'), m = el('llm-model'), b1 = el('llm-save'), b2 = el('llm-test'), b3 = el('llm-clear');
      if (!k || !m || !b1 || !b2 || !b3) return false;
      var saved = loadSettings(storage); if (saved.model) m.value = saved.model;
      b1.addEventListener('click', onSave); b2.addEventListener('click', onTest); b3.addEventListener('click', onClear);
      showSummary();
      if (!storage) say('This browser does not allow saving here, so the key cannot be kept.', true);
      return true;
    }
    return { start: start, onSave: onSave, onTest: onTest, onClear: onClear, showSummary: showSummary };
  }

  return { OR_URL: OR_URL, KEY_NAME: KEY_NAME, MODEL_NAME: MODEL_NAME, cleanKey: cleanKey, cleanModel: cleanModel, checkSettings: checkSettings, loadSettings: loadSettings, saveSettings: saveSettings, clearSettings: clearSettings, describeSettings: describeSettings, askModel: askModel, testConnection: testConnection, createLlmApp: createLlmApp };
});

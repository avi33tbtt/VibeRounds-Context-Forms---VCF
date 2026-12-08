/* VCF AI settings (T-100a). Plain browser JS; also require-able for tests.
 * The OpenRouter key and model are kept in THIS browser (localStorage) and the browser calls OpenRouter directly.
 * The VCF server never sees the key and has no LLM code. Nothing from a patient file is ever sent: only text typed on this page.
 *   cleanKey / cleanModel / checkSettings   validate what was typed
 *   loadSettings / saveSettings / clearSettings(storage)   storage is passed in (the browser's localStorage, or a fake in tests)
 *   describeSettings(settings)   what the page may show (last 4 characters of a long key, never the key)
 *   askModel({ fetch, settings, messages, timeoutMs?, maxTokens? })   one request to OpenRouter -> { ok, text } or { ok:false, error:{code,message} }
 *   testConnection({ fetch, settings })
 *   createLlmApp({ doc, fetch, storage }).start()
 * T-100b (draft a form from a concept; the same validator as a human draft decides):
 *   buildDraftMessages(concept) / parseDraftReply(text) / makeDraftSpec(...)   prompt, strict reply parsing, spec whitelist (origin is always "llm")
 *   draftForm({ fetch, settings, concept, createdBy })   model -> spec -> POST /authoring/build -> { ok, form } or the reasons
 *   saveDraft(fetch, form)   PUT /authoring/forms/:id (a draft only, never automatic)
 *   createDraftApp({ doc, fetch, storage }).start()
 * T-102: makeLogger(fetch) -> log(entry): POST /authoring/llm-log; draftForm and proposeRelationships take { log } and use no answer that was not logged.
 * T-101 (propose relationships for one chosen form; output is always origin "llm", status "proposed", no evidence, no reviewer):
 *   buildProposeMessages(form) / parseProposalReply(text) / makeProposalSpec(...)   prompt, strict reply parsing, spec whitelist
 *   proposeRelationships({ fetch, settings, form, createdBy })   model -> trigger codes checked against the demo terminology -> specs (nothing saved)
 *   saveProposal(fetch, spec)   POST /authoring/relationships (proposed only, never automatic)
 *   createProposeApp({ doc, fetch, storage }).start()
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else {
    root.VCFLlm = factory();
    if (root.document && root.document.getElementById) {
      var store = null;
      try { store = root.localStorage || null; } catch (e) { store = null; }   // a browser can refuse storage
      var args = { doc: root.document, fetch: root.fetch.bind(root), storage: store };
      root.VCFLlm.createLlmApp(args).start(); root.VCFLlm.createDraftApp(args).start(); root.VCFLlm.createProposeApp(args).start();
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

  // ---- T-100b: draft a form from one chosen concept. The model proposes; the builder's validator decides; a person saves.
  function trim(v) { return String(v === undefined || v === null ? '' : v).trim(); }
  function validConcept(c) { return !!c && typeof c === 'object' && typeof c.system === 'string' && typeof c.code === 'string' && typeof c.display === 'string' && !!c.system && !!c.code; }

  function buildDraftMessages(concept) {
    var sys = [
      'You draft ONE small FHIR questionnaire as a JSON spec for a prototype. Answer with a single JSON object and nothing else: no prose, no markdown.',
      'Shape: {"title": text, "items": [item, ...]} with 1 to 6 items, one clinical interaction.',
      'Item: {"linkId": lowercase-with-hyphens, "text": the question, "type": one of decimal|integer|boolean|date|dateTime|string|choice, "kind": one of measurement|lab|diagnosis|drug|other, "concept": {"code": text, "display": text}, "unit": UCUM code, "required": true|false, "options": [{"code": text, "display": text}]}.',
      'Rules: kind measurement or lab uses a LOINC code; drug uses RxNorm; diagnosis and other use SNOMED CT. Leave out concept.system. decimal and integer items need a UCUM unit; other items must not have one. options only for choice. Use a code only if you are sure it is real; otherwise leave the item out.',
      'Do not include id, version, status, origin, createdBy or any review field. Use no personal data. Make no claim that the form is clinically valid.'
    ].join('\n');
    var user = 'Draft a small form for this concept.\nSystem: ' + concept.system + '\nCode: ' + concept.code + '\nDisplay: ' + concept.display;
    return [{ role: 'system', content: sys }, { role: 'user', content: user }];
  }

  function bad(code, message) { return { ok: false, error: { code: code, message: message } }; }

  // T-102: every model call is logged (prompt messages + raw reply) through the server's append-only log BEFORE the answer is used.
  // No log function given (tests of the pure parts) = nothing to log; the apps always pass one. If logging fails, the answer is not used.
  function makeLogger(fetchFn) {
    var failed = function () { return bad('log-failed', 'The prompt and answer could not be logged, so the answer was not used.'); };
    return function (entry) {
      return Promise.resolve().then(function () {
        return fetchFn('/authoring/llm-log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry) });
      }).then(function (res) {
        return res.text().then(function () {
          if (res.status === 201) return { ok: true };
          if (res.status === 404) return bad('authoring-off', 'Authoring is off. Start the server with --allow-authoring.');
          return failed();
        });
      }).catch(failed);
    };
  }
  function logCall(opt, kind, subject, msgs, reply) {
    if (typeof opt.log !== 'function') return Promise.resolve({ ok: true });
    return opt.log({ kind: kind, model: (opt.settings || {}).model, subject: subject, createdBy: trim(opt.createdBy), messages: msgs, reply: reply });
  }

  // The whole answer must be one JSON object (a single fenced block is tolerated). Prose around it is refused, never "repaired".
  function parseDraftReply(t) {
    var s = typeof t === 'string' ? t.trim() : '';
    var m = /^```(?:json)?[ \t]*\n([\s\S]*?)\n```$/.exec(s);
    if (m) s = m[1].trim();
    if (!s) return bad('empty-answer', 'The model sent an empty answer.');
    if (s.charAt(0) !== '{' || s.charAt(s.length - 1) !== '}') return bad('not-json-only', 'The model answer was not a single JSON object, so nothing was used.');
    var o;
    try { o = JSON.parse(s); } catch (e) { return bad('bad-json', 'The model answer was not valid JSON, so nothing was used.'); }
    if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.items) || !o.items.length) return bad('no-items', 'The model answer had no items.');
    if (o.items.length > 12) return bad('too-many-items', 'The model answer had too many items for one small form.');
    return { ok: true, draft: o };
  }

  function slug(v) { var x = String(v).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, ''); return 'llm-' + (x || 'draft'); }

  // Only these fields come from the model (title, items). Everything else is set here, so a model cannot name a status, an origin, a reviewer or an id.
  function makeDraftSpec(draft, concept, createdBy, model) {
    var title = typeof draft.title === 'string' && draft.title.trim() ? draft.title.trim().slice(0, 120) : concept.display;
    return {
      id: slug(concept.display), title: title, version: 1, createdBy: trim(createdBy), origin: 'llm',
      source: 'LLM draft (' + model + ' via OpenRouter), not reviewed', contextConcepts: [concept.system + '|' + concept.code], items: draft.items
    };
  }

  function reasons(list) {
    return (Array.isArray(list) ? list : []).slice(0, 20).map(function (e) {
      if (typeof e === 'string') return e;
      return e && typeof e.message === 'string' ? (typeof e.path === 'string' ? e.path + ': ' : '') + e.message : 'A check failed.';
    });
  }

  function draftForm(o) {
    var opt = o || {};
    if (!validConcept(opt.concept)) return Promise.resolve(bad('no-concept', 'Choose a concept first.'));
    if (!trim(opt.createdBy)) return Promise.resolve(bad('created-by-required', 'Enter your name first: a draft needs a named author.'));
    var settings = opt.settings || {};
    return askModel({ fetch: opt.fetch, settings: settings, messages: buildDraftMessages(opt.concept), maxTokens: 1800, timeoutMs: 90000 }).then(function (r) {
      if (!r.ok) return r;
      return logCall(opt, 'form-draft', opt.concept.system + '|' + opt.concept.code, buildDraftMessages(opt.concept), r.text).then(function (l) { return l.ok ? r : l; });
    }).then(function (r) {
      if (!r.ok) return r;
      var p = parseDraftReply(r.text);
      if (!p.ok) return p;
      var spec = makeDraftSpec(p.draft, opt.concept, opt.createdBy, settings.model);
      return Promise.resolve().then(function () {
        return opt.fetch('/authoring/build', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(spec) });
      }).then(function (res) {
        return res.text().then(function (body) {
          var j = null;
          try { j = JSON.parse(body); } catch (e) { j = null; }
          if (res.status === 200 && j && j.form && typeof j.form === 'object') {
            if (j.form.origin !== 'llm' || j.form.status !== 'draft') return bad('unexpected-form', 'The server returned a form that is not an LLM draft, so it was not used.');
            return { ok: true, form: j.form };
          }
          if (res.status === 404) return bad('authoring-off', 'Authoring is off. Start the server with --allow-authoring.');
          if (res.status === 422 && j && j.error) return { ok: false, error: { code: 'refused', message: 'The checks refused the draft. Nothing was saved.', errors: reasons(j.error.errors) } };
          return bad('build-failed', 'The server could not check the draft.');
        });
      }).catch(function () { return bad('unreachable', 'Cannot reach the VCF server.'); });
    });
  }

  function saveDraft(fetchFn, form) {
    if (typeof fetchFn !== 'function' || !form || typeof form.id !== 'string' || form.origin !== 'llm' || form.status !== 'draft') return Promise.resolve(bad('not-a-draft', 'Only an LLM draft can be saved from this page.'));
    return Promise.resolve().then(function () {
      return fetchFn('/authoring/forms/' + encodeURIComponent(form.id), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) });
    }).then(function (res) {
      return res.text().then(function (body) {
        var j = null;
        try { j = JSON.parse(body); } catch (e) { j = null; }
        if (res.status === 200 && j && typeof j.saved === 'string') return { ok: true, saved: j.saved };
        if (res.status === 404) return bad('authoring-off', 'Authoring is off. Start the server with --allow-authoring.');
        if (j && j.error && typeof j.error.message === 'string') return { ok: false, error: { code: 'save-refused', message: 'The draft was not saved: ' + j.error.message, errors: reasons(j.error.errors) } };
        return bad('save-failed', 'The draft was not saved.');
      });
    }).catch(function () { return bad('unreachable', 'Cannot reach the VCF server.'); });
  }

  function createDraftApp(o) {
    var doc = o.doc, fetchFn = o.fetch, storage = o.storage === undefined ? null : o.storage, dtoken = 0, concept = null, form = null;
    function el(id) { return doc.getElementById(id); }
    function say(msg, isBad) { var s = el('d-status'); if (s) { s.textContent = msg; if (s.classList) { if (isBad) s.classList.add('err'); else s.classList.remove('err'); } } }
    function showErrors(list) {
      var ul = el('d-errors'); ul.textContent = '';
      (list || []).forEach(function (m) { var li = doc.createElement('li'); li.textContent = m; ul.appendChild(li); });
    }
    function reset() { form = null; el('d-preview').textContent = ''; showErrors([]); }
    function onSearch() {
      var mine = ++dtoken, q = trim(el('d-q').value), ul = el('d-results');
      ul.textContent = '';
      return Promise.resolve().then(function () { return fetchFn('/authoring/concepts?q=' + encodeURIComponent(q)); }).then(function (res) {
        return res.text().then(function (body) {
          if (mine !== dtoken) return;
          if (res.status === 404) { say('Authoring is off. Start the server with --allow-authoring.', true); return; }
          var j = null; try { j = JSON.parse(body); } catch (e) { j = null; }
          if (res.status !== 200 || !j || !Array.isArray(j.concepts)) { say('The concept search failed.', true); return; }
          if (!j.concepts.length) { var none = doc.createElement('li'); none.textContent = 'No concept found in the demo list.'; ul.appendChild(none); return; }
          j.concepts.forEach(function (c) {
            if (!validConcept(c)) return;
            var li = doc.createElement('li'), b = doc.createElement('button');
            li.textContent = c.display + ' (' + c.code + ') ';
            b.textContent = 'Use'; b.type = 'button';
            b.addEventListener('click', function () { concept = { system: c.system, code: c.code, display: c.display }; reset(); el('d-chosen').textContent = 'Chosen: ' + c.display + ' (' + c.code + ')'; say('', false); });
            li.appendChild(b); ul.appendChild(li);
          });
        });
      }).catch(function () { if (mine === dtoken) say('Cannot reach the VCF server.', true); });
    }
    function onGo() {
      var mine = ++dtoken; reset();
      say('Asking the model…', false);
      return draftForm({ fetch: fetchFn, log: makeLogger(fetchFn), settings: loadSettings(storage), concept: concept, createdBy: el('d-by').value }).then(function (r) {
        if (mine !== dtoken) return;   // a newer draft click wins; an old answer is dropped
        if (!r.ok) { say(r.error.message, true); showErrors(r.error.errors); return; }
        form = r.form; el('d-preview').textContent = JSON.stringify(r.form, null, 2);
        say('The draft passes the checks. Not saved. Read it before you save: codes are not verified against a terminology source.', false);
      });
    }
    function onSave() {
      var mine = ++dtoken;
      if (!form) { say('Draft a form first.', true); return Promise.resolve(); }
      return saveDraft(fetchFn, form).then(function (r) {
        if (mine !== dtoken) return;
        if (r.ok) say('Saved ' + r.saved + ' (origin llm, draft, not reviewed).', false); else { say(r.error.message, true); showErrors(r.error.errors); }
      });
    }
    function start() {
      var ids = ['d-q', 'd-search', 'd-results', 'd-chosen', 'd-by', 'd-go', 'd-save', 'd-status', 'd-errors', 'd-preview'];
      for (var i = 0; i < ids.length; i++) if (!el(ids[i])) return false;
      el('d-search').addEventListener('click', onSearch); el('d-go').addEventListener('click', onGo); el('d-save').addEventListener('click', onSave);
      return true;
    }
    return { start: start, onSearch: onSearch, onGo: onGo, onSave: onSave };
  }

  // ---- T-101: propose relationships for one chosen form. The model proposes trigger codes and a rationale; the page sets everything else.
  // Evidence is always empty and there is no reviewer, so nothing here can be reviewed: a human adds evidence, context and a name later (command line, F-050).
  var SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/, SNOMED_RE = /^https?:\/\/snomed\.info\/sct$/, CODE_RE = /^[0-9]{3,18}$/;
  function validForm(f) { return !!f && typeof f === 'object' && typeof f.id === 'string' && SLUG_RE.test(f.id) && typeof f.title === 'string' && !!f.title && typeof f.version === 'number' && f.version % 1 === 0 && f.version >= 1; }

  function buildProposeMessages(form) {
    var ctx = (Array.isArray(form.contextConcepts) ? form.contextConcepts : []).filter(function (c) { return typeof c === 'string'; }).slice(0, 10).join(', ');
    var sys = [
      'You propose possible trigger concepts for ONE small FHIR questionnaire in a prototype. Answer with a single JSON object and nothing else: no prose, no markdown.',
      'Shape: {\"proposals\": [{\"trigger\": [{\"code\": text, \"display\": text}], \"rationale\": text}]} with 1 to 3 proposals; each trigger has 1 to 3 SNOMED CT concepts (a diagnosis or clinical finding after which a person might consider this form).',
      'code is the SNOMED CT concept id only (digits). Use a code only if you are sure it is real; otherwise leave the proposal out.',
      'rationale is one or two plain sentences on why the form may be worth considering. Say \"may\" or \"consider\"; never give an instruction or a clinical claim.',
      'Do not include evidence, references, status, origin, reviewer, id or conditions. Use no personal data.'
    ].join('\n');
    var user = 'Propose triggers for this form.\nForm id: ' + form.id + '\nTitle: ' + form.title + '\nVersion: ' + form.version + (ctx ? '\nContext concepts: ' + ctx : '');
    return [{ role: 'system', content: sys }, { role: 'user', content: user }];
  }

  // Strict, like parseDraftReply: one JSON object, nothing around it. Any malformed proposal refuses the whole answer (never repaired).
  function parseProposalReply(t) {
    var s = typeof t === 'string' ? t.trim() : '';
    var m = /^```(?:json)?[ \t]*\n([\s\S]*?)\n```$/.exec(s);
    if (m) s = m[1].trim();
    if (!s) return bad('empty-answer', 'The model sent an empty answer.');
    if (s.charAt(0) !== '{' || s.charAt(s.length - 1) !== '}') return bad('not-json-only', 'The model answer was not a single JSON object, so nothing was used.');
    var o;
    try { o = JSON.parse(s); } catch (e) { return bad('bad-json', 'The model answer was not valid JSON, so nothing was used.'); }
    if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.proposals) || !o.proposals.length) return bad('no-proposals', 'The model answer had no proposals.');
    if (o.proposals.length > 5) return bad('too-many-proposals', 'The model answer had too many proposals.');
    var out = [];
    for (var i = 0; i < o.proposals.length; i++) {
      var p = o.proposals[i];
      if (!p || typeof p !== 'object' || Array.isArray(p) || !Array.isArray(p.trigger) || !p.trigger.length || p.trigger.length > 3 || typeof p.rationale !== 'string' || !p.rationale.trim())
        return bad('bad-proposal', 'Proposal ' + (i + 1) + ' was not a trigger list with a rationale, so nothing was used.');
      var codes = [];
      for (var j = 0; j < p.trigger.length; j++) {
        var c = p.trigger[j];
        if (!c || typeof c !== 'object' || typeof c.code !== 'string' || !CODE_RE.test(c.code.trim())) return bad('bad-proposal', 'Proposal ' + (i + 1) + ' had a trigger code that is not a SNOMED CT concept id, so nothing was used.');
        if (codes.indexOf(c.code.trim()) < 0) codes.push(c.code.trim());
      }
      out.push({ codes: codes, rationale: p.rationale.trim().slice(0, 900) });   // only codes and the rationale are taken from the model
    }
    return { ok: true, proposals: out };
  }

  // concepts: [{ system, code, display }] as the demo terminology returned them (the model's own displays are never used).
  function makeProposalSpec(rationale, concepts, form, createdBy, model) {
    var tail = slug(concepts.map(function (c) { return c.display; }).join(' ')).replace(/^llm-/, '');
    var id = ('llm-' + form.id.slice(0, 24) + '-' + tail).slice(0, 64).replace(/-+$/, '');
    return {
      id: id, status: 'proposed', origin: 'llm', type: 'suggests-form',
      trigger: { anyOf: concepts.map(function (c) { return c.system + '|' + c.code; }) }, form: { id: form.id, version: form.version },
      context: {}, rationale: ('LLM proposal, not reviewed: ' + rationale).slice(0, 1000), evidence: [],
      provenance: { source: 'LLM proposal (' + model + ' via OpenRouter), not reviewed' }, createdBy: trim(createdBy)
    };
  }

  function lookupSnomed(fetchFn, code) {   // -> concept from the demo terminology, or null; throws on a failed request
    return Promise.resolve().then(function () { return fetchFn('/authoring/concepts?q=' + encodeURIComponent(code)); }).then(function (res) {
      return res.text().then(function (body) {
        if (res.status === 404) { var e = new Error('off'); e.authoringOff = true; throw e; }
        var j = null; try { j = JSON.parse(body); } catch (x) { j = null; }
        if (res.status !== 200 || !j || !Array.isArray(j.concepts)) { var f = new Error('lookup'); f.lookupFailed = true; throw f; }
        for (var i = 0; i < j.concepts.length; i++) { var c = j.concepts[i]; if (validConcept(c) && c.code === code && SNOMED_RE.test(c.system)) return { system: c.system, code: c.code, display: c.display }; }
        return null;
      });
    });
  }

  function proposeRelationships(o) {
    var opt = o || {}, settings = opt.settings || {};
    if (!validForm(opt.form)) return Promise.resolve(bad('no-form', 'Choose a form first.'));
    if (!trim(opt.createdBy)) return Promise.resolve(bad('created-by-required', 'Enter your name first: a proposal needs a named author.'));
    return askModel({ fetch: opt.fetch, settings: settings, messages: buildProposeMessages(opt.form), maxTokens: 1500, timeoutMs: 90000 }).then(function (r) {
      if (!r.ok) return r;
      return logCall(opt, 'relationship-proposal', opt.form.id, buildProposeMessages(opt.form), r.text).then(function (l) { return l.ok ? r : l; });
    }).then(function (r) {
      if (!r.ok) return r;
      var p = parseProposalReply(r.text);
      if (!p.ok) return p;
      var items = [], refused = [], seen = {}, chain = Promise.resolve();
      p.proposals.forEach(function (prop, i) {
        chain = chain.then(function () {
          var found = [], k = 0;
          function next() {
            if (k >= prop.codes.length) return Promise.resolve();
            var code = prop.codes[k++];
            return lookupSnomed(opt.fetch, code).then(function (c) {
              if (!c) { refused.push({ proposal: i + 1, code: code, message: 'Proposal ' + (i + 1) + ': code ' + code + ' is not in the demo SNOMED CT list, so the proposal was dropped.' }); found = null; return; }
              if (found) found.push(c);
              return next();
            });
          }
          return next().then(function () {
            if (!found) return;
            var spec = makeProposalSpec(prop.rationale, found, opt.form, opt.createdBy, settings.model);
            if (seen[spec.id]) { refused.push({ proposal: i + 1, code: '', message: 'Proposal ' + (i + 1) + ' repeats an earlier one, so it was dropped.' }); return; }
            seen[spec.id] = true; items.push({ spec: spec, concepts: found });
          });
        });
      });
      return chain.then(function () { return { ok: true, items: items, refused: refused }; }).catch(function (e) {
        if (e && e.authoringOff) return bad('authoring-off', 'Authoring is off. Start the server with --allow-authoring.');
        return e && e.lookupFailed ? bad('lookup-failed', 'The concept check failed, so nothing was used.') : bad('unreachable', 'Cannot reach the VCF server.');
      });
    });
  }

  function saveProposal(fetchFn, spec) {
    var okShape = !!spec && typeof spec === 'object' && typeof spec.id === 'string' && spec.origin === 'llm' && spec.status === 'proposed' && !('reviewedBy' in spec) && Array.isArray(spec.evidence) && !spec.evidence.length && !('checksum' in spec);
    if (typeof fetchFn !== 'function' || !okShape) return Promise.resolve(bad('not-a-proposal', 'Only an LLM proposal with no evidence and no reviewer can be saved from this page.'));
    return Promise.resolve().then(function () {
      return fetchFn('/authoring/relationships', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(spec) });
    }).then(function (res) {
      return res.text().then(function (body) {
        var j = null; try { j = JSON.parse(body); } catch (e) { j = null; }
        if (res.status === 201 && j && typeof j.saved === 'string') return { ok: true, saved: j.saved };
        if (res.status === 404) return bad('authoring-off', 'Authoring is off. Start the server with --allow-authoring.');
        if (j && j.error && typeof j.error.message === 'string') return { ok: false, error: { code: 'save-refused', message: 'The proposal was not saved: ' + j.error.message, errors: reasons(j.error.errors) } };
        return bad('save-failed', 'The proposal was not saved.');
      });
    }).catch(function () { return bad('unreachable', 'Cannot reach the VCF server.'); });
  }

  function createProposeApp(o) {
    var doc = o.doc, fetchFn = o.fetch, storage = o.storage === undefined ? null : o.storage, ptoken = 0, forms = [];
    function el(id) { return doc.getElementById(id); }
    function say(msg, isBad) { var s = el('p-status'); if (s) { s.textContent = msg; if (s.classList) { if (isBad) s.classList.add('err'); else s.classList.remove('err'); } } }
    function showErrors(list) {
      var ul = el('p-errors'); ul.textContent = '';
      (list || []).forEach(function (m) { var li = doc.createElement('li'); li.textContent = m; ul.appendChild(li); });
    }
    function reset() { el('p-list').textContent = ''; showErrors([]); }
    function chosenForm() { var id = el('p-form').value; for (var i = 0; i < forms.length; i++) if (forms[i].id === id) return forms[i]; return null; }
    function loadForms() {
      return Promise.resolve().then(function () { return fetchFn('/forms'); }).then(function (res) {
        return res.text().then(function (body) {
          var j = null; try { j = JSON.parse(body); } catch (e) { j = null; }
          if (res.status !== 200 || !j || !Array.isArray(j.forms)) { say('The form list could not be loaded.', true); return; }
          forms = j.forms.filter(validForm);
          var sel = el('p-form'); sel.textContent = '';
          forms.forEach(function (f) { var op = doc.createElement('option'); op.value = f.id; op.textContent = f.title + ' (' + f.id + ' v' + f.version + ', ' + (typeof f.status === 'string' ? f.status : '?') + ')'; sel.appendChild(op); });
          if (!forms.length) say('No form is available. Start the server with --demo, or release a form first.', true);
        });
      }).catch(function () { say('Cannot reach the VCF server.', true); });
    }
    function addItem(item) {
      var li = doc.createElement('li'), pre = doc.createElement('pre'), b = doc.createElement('button'), names = item.concepts.map(function (c) { return c.display + ' (' + c.code + ')'; }).join(', ');
      li.textContent = 'Trigger: ' + names + ' -> form ' + item.spec.form.id + ' v' + item.spec.form.version + '. Status proposed, origin llm, no evidence, no reviewer. ';
      pre.textContent = JSON.stringify(item.spec, null, 2);
      b.textContent = 'Save proposal'; b.type = 'button';
      b.addEventListener('click', function () {
        b.disabled = true;
        return saveProposal(fetchFn, item.spec).then(function (r) {
          if (r.ok) say('Saved ' + r.saved + ' (origin llm, proposed, not reviewed).', false); else { b.disabled = false; say(r.error.message, true); showErrors(r.error.errors); }
        });
      });
      li.appendChild(b); li.appendChild(pre); el('p-list').appendChild(li);
    }
    function onGo() {
      var mine = ++ptoken; reset();
      say('Asking the model…', false);
      return proposeRelationships({ fetch: fetchFn, log: makeLogger(fetchFn), settings: loadSettings(storage), form: chosenForm(), createdBy: el('p-by').value }).then(function (r) {
        if (mine !== ptoken) return;   // a newer click wins; an old answer is dropped
        if (!r.ok) { say(r.error.message, true); return; }
        r.items.forEach(addItem);
        showErrors(r.refused.map(function (x) { return x.message; }));
        say(r.items.length ? r.items.length + ' proposal(s) ready. Nothing is saved. Read each one: codes are checked against the demo list only, and evidence is empty.' : 'No proposal could be used.', !r.items.length);
      });
    }
    function start() {
      var ids = ['p-form', 'p-by', 'p-go', 'p-status', 'p-errors', 'p-list'];
      for (var i = 0; i < ids.length; i++) if (!el(ids[i])) return false;
      el('p-go').addEventListener('click', onGo);
      loadForms();
      return true;
    }
    return { start: start, onGo: onGo, loadForms: loadForms };
  }

  return { OR_URL: OR_URL, KEY_NAME: KEY_NAME, MODEL_NAME: MODEL_NAME, cleanKey: cleanKey, cleanModel: cleanModel, checkSettings: checkSettings, loadSettings: loadSettings, saveSettings: saveSettings, clearSettings: clearSettings, describeSettings: describeSettings, askModel: askModel, testConnection: testConnection, createLlmApp: createLlmApp, buildDraftMessages: buildDraftMessages, parseDraftReply: parseDraftReply, makeDraftSpec: makeDraftSpec, draftForm: draftForm, saveDraft: saveDraft, createDraftApp: createDraftApp, buildProposeMessages: buildProposeMessages, parseProposalReply: parseProposalReply, makeProposalSpec: makeProposalSpec, proposeRelationships: proposeRelationships, saveProposal: saveProposal, createProposeApp: createProposeApp, makeLogger: makeLogger };
});

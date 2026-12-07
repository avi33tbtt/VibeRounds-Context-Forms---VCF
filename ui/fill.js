/* VCF fill page (T-072d, decision F-037): plain browser JS, no libraries, no inline code.
 *
 * One file, two homes: loaded as a plain <script> in the browser (global `VCFFill`) and required by Node tests.
 * Shape (F-037): a pure core (no DOM, no network, no clock) plus a thin wiring part that takes `doc` and `fetch`
 * as arguments, so Node can test it with a real server and a tiny fake `doc`. Tests live in src/ui/ui-check.js, not here.
 *
 *   createFillApp({ doc, fetch, onOpen?, renderer?, maxBytes? }) -> { start() }   (T-072d4, F-040) file chosen -> POST /suggest -> suggestions; "Open form" -> onOpen({ formId, formVersion, bundleText })
 *       without `onOpen`, "Open form" does POST /prefill (stored bundle text) + GET /forms/:id/questionnaire, shows the prefill summary and
 *       mounts the form with VCFRenderer (or `opts.renderer`) with { values, notes, onResponse } (T-072d5, F-041)
 *   start(doc)                      browser entry: createFillApp with the page's own fetch; does nothing without a document (Node)
 *   parseBundleText(text, opts?)    -> { ok, bundle? , error? { code, message } }   never throws (T-072d2)
 *       opts.maxBytes (default 1,000,000, the server's limit); codes: not-text, empty, too-big, not-json, not-an-object, not-a-bundle
 *   suggestionsView(result)         -> view model of a POST /suggest result (T-072d2, F-038)
 *       { kind: 'suggestions' | 'none' | 'insufficient-context', reason, asOf, demo, cards[], suppressed[], gaps[], skipped[] }
 *   suggestionsHtml(vm)             -> escaped HTML for #vcf-suggestions (a DEMO label first on a demo card, one "Open form" button per card)
 *   prefillView(result)             -> view model of a POST /prefill result (T-072d3, F-039)
 *       { status: 'ok' | 'insufficient-context', reason, demo, formLine, values, notes, rows[], leftEmpty[] }
 *   prefillSummaryHtml(vm)          -> escaped HTML: "Prefilled values (please check)" table (item, value, unit, date, age) and a "Not prefilled" list
 *   rendererOptions(vm)             -> { values, notes } (copies) for VCFRenderer.mount / renderHtml
 *
 * Rules that bind this file: no eval, no inline script, no storage or cookies, only relative "/..." fetches,
 * every string from the server escaped or set with textContent. Fixed page wording avoids the order-like words
 * (src/runtime/explain.js `orderLikeWords`), so the page only says "consider / available" things.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.VCFFill = factory(); if (root.document) root.VCFFill.start(root.document); }   // the one-line start call (F-037): no inline script on the page
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var MAX_BYTES = 1000000;   // the server's own limit for a posted Bundle (docs/API.md)
  var DEMO_LABEL = 'DEMO';
  var UNREACHABLE = 'Cannot reach the VCF server.';
  var NO_SUBJECT = 'The file names no patient, so no Observations file is offered.';
  var NO_OBS = 'No Observations could be made from this response.';

  function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function str(x) { return typeof x === 'string' ? x : typeof x === 'number' && isFinite(x) ? String(x) : ''; }
  function strList(x) { return Array.isArray(x) ? x.map(str) : []; }

  function esc(x) {
    return String(x).replace(/[&<>"'`]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c];
    });
  }

  function utf8Length(text) {   // bytes of the text as UTF-8 (a lone surrogate counts as 3, like the replacement character)
    var n = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  function fail(code, message) { return { ok: false, error: { code: code, message: message } }; }

  function parseBundleText(text, opts) {
    var maxBytes = opts && typeof opts.maxBytes === 'number' && opts.maxBytes > 0 ? opts.maxBytes : MAX_BYTES;
    if (typeof text !== 'string') return fail('not-text', 'The file could not be read as text.');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);   // a byte order mark is not part of the JSON
    if (text.trim() === '') return fail('empty', 'The file is empty.');
    if (utf8Length(text) > maxBytes) return fail('too-big', 'The file is larger than ' + maxBytes + ' bytes.');
    var value;
    try { value = JSON.parse(text); } catch (e) { return fail('not-json', 'The file is not valid JSON.'); }
    if (!isObj(value)) return fail('not-an-object', 'The file holds something other than one JSON object (a FHIR Bundle).');
    if (value.resourceType !== 'Bundle') return fail('not-a-bundle', 'The file is not a FHIR Bundle (its resourceType is not "Bundle").');
    return { ok: true, bundle: value };
  }

  function cardOf(s) {
    if (!isObj(s)) return { formId: '', formVersion: '', relationshipId: '', reviewState: '', demo: false, text: 'This suggestion could not be read.', matched: [], missing: [], evidence: [] };
    return {
      formId: str(s.formId), formVersion: str(s.formVersion), relationshipId: str(s.relationshipId), relationshipVersion: str(s.relationshipVersion),
      reviewState: str(s.reviewState), demo: s.demo === true, text: str(s.text),
      matched: strList(s.matched), missing: strList(s.missing),
      evidence: Array.isArray(s.evidence) ? s.evidence.map(function (e) { return isObj(e) ? { type: str(e.type), ref: str(e.ref), note: str(e.note) } : { type: '', ref: '', note: '' }; }) : []
    };
  }
  function suppressedOf(x) { x = isObj(x) ? x : {}; return { relationshipId: str(x.relationshipId), formId: str(x.formId), code: str(x.code), reason: str(x.message) || str(x.code) }; }
  function gapOf(x) { x = isObj(x) ? x : {}; return { source: str(x.source), code: str(x.code), reason: str(x.message) || str(x.code) }; }
  function skippedOf(x) { x = isObj(x) ? x : {}; return { relationshipId: str(x.relationshipId), code: str(x.code), reason: str(x.message) || str(x.code) }; }
  function listOf(x, f) { return Array.isArray(x) ? x.map(f) : []; }

  function suggestionsView(result) {
    var vm = { kind: 'insufficient-context', reason: '', asOf: null, demo: false, cards: [], suppressed: [], gaps: [], skipped: [] };
    if (!isObj(result)) { vm.reason = 'The answer from the server could not be read.'; return vm; }
    vm.asOf = str(result.asOf) || null;
    vm.demo = result.demo === true;
    vm.cards = listOf(result.suggestions, cardOf);
    vm.suppressed = listOf(result.suppressed, suppressedOf);
    vm.gaps = listOf(result.gaps, gapOf);
    vm.skipped = listOf(result.skipped, skippedOf);
    if (result.status === 'ok') vm.kind = vm.cards.length ? 'suggestions' : 'none';
    else {
      vm.kind = 'insufficient-context';   // also for an unknown status: never turned into "none" or into a guess
      vm.cards = [];                      // an unreadable answer offers no form
      vm.reason = result.status === 'insufficient-context' ? (str(result.reason) || 'The data could not be read well enough to decide.')
        : 'The server answered in a way this page does not understand.';
    }
    return vm;
  }

  function listHtml(items) { return '<ul>' + items.map(function (i) { return '<li>' + esc(i) + '</li>'; }).join('') + '</ul>'; }

  function cardHtml(c) {
    var h = '<article class="vcf-card" data-demo="' + (c.demo ? 'true' : 'false') + '">';
    if (c.demo) h += '<p class="vcf-demo"><strong>' + DEMO_LABEL + '</strong> (relationship not reviewed)</p>';
    h += '<p class="vcf-text">' + esc(c.text) + '</p>';
    h += '<p class="vcf-label">Matched</p>' + (c.matched.length ? listHtml(c.matched) : '<p>Nothing listed.</p>');
    h += '<p class="vcf-label">Not found</p>' + (c.missing.length ? listHtml(c.missing) : '<p>Nothing listed.</p>');
    h += '<p class="vcf-label">Evidence</p>' + (c.evidence.length ? listHtml(c.evidence.map(function (e) { return e.type + ': ' + e.ref + (e.note ? ' (' + e.note + ')' : ''); })) : '<p>No evidence listed.</p>');
    h += '<p class="vcf-meta">Form ' + esc(c.formId) + ', version ' + esc(c.formVersion) + '. Relationship ' + esc(c.relationshipId) + ', review state ' + esc(c.reviewState) + '.</p>';
    if (c.formId) h += '<button type="button" class="vcf-open" data-form-id="' + esc(c.formId) + '" data-form-version="' + esc(c.formVersion) + '">Open form</button>';   // an unreadable entry has no form to open
    return h + '</article>';
  }

  function suggestionsHtml(vm) {
    var h = '';
    if (!isObj(vm)) vm = suggestionsView(null);
    if (vm.kind === 'suggestions') h += vm.cards.map(cardHtml).join('');
    else if (vm.kind === 'none') h += '<p class="vcf-none">No form suggested for this file.</p>';
    else h += '<p class="vcf-insufficient"><strong>Not enough information to decide.</strong> ' + esc(vm.reason) + '</p>';
    if (vm.suppressed.length) {
      h += '<section class="vcf-suppressed"><h3>Not suggested, and why</h3><ul>' + vm.suppressed.map(function (x) {
        return '<li>' + esc(x.formId) + ' (' + esc(x.relationshipId) + '): ' + esc(x.reason) + '</li>'; }).join('') + '</ul></section>';
    }
    if (vm.gaps.length) {
      h += '<section class="vcf-gaps"><h3>Could not be decided</h3><ul>' + vm.gaps.map(function (x) {
        return '<li>' + esc(x.source) + ': ' + esc(x.reason) + '</li>'; }).join('') + '</ul></section>';
    }
    if (vm.skipped.length) {
      h += '<section class="vcf-skipped"><h3>Not evaluated</h3><ul>' + vm.skipped.map(function (x) {
        return '<li>' + esc(x.relationshipId) + ': ' + esc(x.reason) + '</li>'; }).join('') + '</ul></section>';
    }
    return h;
  }

  // ---- prefill view (T-072d3, F-039) ----
  var REASON_WORDS = {
    'no-code': 'This item has no code, so nothing can be matched.',
    'no-observation': 'No usable observation with this code was found.',
    'type-not-prefillable': 'This kind of item is never prefilled.',
    'value-type-mismatch': 'The stored value is not a plain number.',
    'unit-mismatch': 'The stored unit differs from the unit of this item (no conversion).',
    'not-a-whole-number': 'The stored value is not a whole number.',
    'not-representable': 'The stored value cannot be shown exactly.',
    'future-dated': 'The stored value is dated after the evaluation date.',
    'not-accepted-by-form': 'The form did not accept the stored value.',
    'values-missing': 'The value could not be passed to the form.',
    'values-unlisted': 'A value without a source was not used.'
  };
  function reasonWords(code) { return Object.prototype.hasOwnProperty.call(REASON_WORDS, code) ? REASON_WORDS[code] : 'Reason code: ' + code; }
  function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function copyValues(raw) {
    var out = {};
    if (isObj(raw)) Object.keys(raw).forEach(function (k) { if (typeof raw[k] === 'string') out[k] = raw[k]; });
    return out;
  }
  function noteOf(id, date, age) {
    var src = 'Prefilled from Observation ' + (id || '(unknown id)');
    if (!date || age === '') return src + ', source date missing: please check';
    return src + ', ' + date + ', ' + age + ' days old: please check';
  }
  function formLineOf(form, demo) {
    if (!isObj(form)) return '';
    var status = str(form.status);
    return 'Form ' + str(form.id) + ', version ' + str(form.version) + ', status ' + (status === 'draft' ? 'draft (demo)' : status) + (demo && status !== 'draft' ? ' (demo mode)' : '');
  }

  function prefillView(result) {
    var vm = { status: 'insufficient-context', reason: '', demo: false, formLine: '', values: {}, notes: {}, rows: [], leftEmpty: [] };
    if (!isObj(result)) { vm.reason = 'The answer from the server could not be read.'; return vm; }
    vm.demo = result.demo === true;
    vm.formLine = formLineOf(result.form, vm.demo);
    if (result.status !== 'ok') {
      vm.reason = result.status === 'insufficient-context' ? (str(result.reason) || 'The data could not be read well enough to prefill.')
        : 'The server answered in a way this page does not understand.';
      return vm;
    }
    vm.status = 'ok';
    var raw = copyValues(result.raw), values = {}, seen = {};
    listOf(result.prefilled, function (e) { return isObj(e) ? e : {}; }).forEach(function (e) {
      var id = str(e.linkId), src = isObj(e.source) ? e.source : {};
      if (!id || !has(raw, id) || has(seen, id)) { vm.leftEmpty.push({ linkId: id, text: str(e.text), code: 'values-missing', words: reasonWords('values-missing') }); return; }
      seen[id] = true;
      values[id] = raw[id];
      var date = str(src.date), age = str(src.ageDays);
      vm.rows.push({ linkId: id, item: str(e.text) || id, value: raw[id], unit: str(e.unit), date: date, ageDays: age, observationId: str(src.observationId) });
      vm.notes[id] = noteOf(str(src.observationId), date, age);
    });
    Object.keys(raw).forEach(function (k) { if (!has(seen, k)) vm.leftEmpty.push({ linkId: k, text: '', code: 'values-unlisted', words: reasonWords('values-unlisted') }); });
    listOf(result.leftEmpty, function (x) { return isObj(x) ? x : {}; }).forEach(function (x) {
      var code = str(x.reason);
      vm.leftEmpty.push({ linkId: str(x.linkId), text: str(x.text), code: code, words: reasonWords(code) });
    });
    vm.values = values;
    return vm;
  }

  function prefillSummaryHtml(vm) {
    if (!isObj(vm)) vm = prefillView(null);
    var h = '<section class="vcf-prefill">';
    if (vm.formLine) h += '<p class="vcf-formline">' + esc(vm.formLine) + '</p>';
    if (vm.status !== 'ok') return h + '<p class="vcf-insufficient"><strong>Prefill is not available.</strong> ' + esc(vm.reason) + '</p></section>';
    if (vm.rows.length) {
      h += '<h3>Prefilled values (please check)</h3><table><thead><tr><th>Item</th><th>Value</th><th>Unit</th><th>Date</th><th>Age (days)</th></tr></thead><tbody>';
      h += vm.rows.map(function (r) {
        return '<tr><td>' + esc(r.item) + '</td><td>' + esc(r.value) + '</td><td>' + esc(r.unit) + '</td><td>' + (r.date ? esc(r.date) : 'source date missing') + '</td><td>' + (r.ageDays !== '' ? esc(r.ageDays) : 'age missing') + '</td></tr>';
      }).join('') + '</tbody></table>';
    } else h += '<p class="vcf-none">Nothing was prefilled.</p>';
    if (vm.leftEmpty.length) {
      h += '<h3>Not prefilled</h3><ul>' + vm.leftEmpty.map(function (x) { return '<li>' + esc(x.text || x.linkId) + ': ' + esc(x.words) + '</li>'; }).join('') + '</ul>';
    }
    return h + '</section>';
  }

  function rendererOptions(vm) {
    if (!isObj(vm)) return { values: {}, notes: {} };
    return { values: copyValues(vm.values), notes: copyValues(vm.notes) };
  }

  // ---- wiring part 1: record file -> suggestions (T-072d4, F-040) ----
  function serverMessage(bodyText, status) {   // only the server's own error.message is shown, never the body, a stack or a code
    var j; try { j = JSON.parse(bodyText); } catch (e) { j = null; }
    if (isObj(j) && isObj(j.error) && typeof j.error.message === 'string') return j.error.message;
    return 'The server answered with status ' + status + '.';
  }

  function createFillApp(opts) {
    if (!isObj(opts)) throw new TypeError('options must be an object');
    var doc = opts.doc;
    if (!doc || typeof doc.getElementById !== 'function') throw new TypeError('doc must have getElementById');
    if (typeof opts.fetch !== 'function') throw new TypeError('fetch must be a function');
    function el(id) { var e = doc.getElementById(id); if (!e) throw new TypeError('missing element #' + id); return e; }
    var fileEl = el('vcf-file'), statusEl = el('vcf-status'), sugEl = el('vcf-suggestions'), formEl = el('vcf-form'), respEl = el('vcf-response');
    var bundleText = null, token = 0, openToken = 0, exToken = 0, subjectId = null;   // the bundle text lives here and nowhere else; openToken guards stale form answers (d5)

    function setStatus(t) { statusEl.textContent = t; }
    function clearForm() {
      exToken++;   // an Observations answer asked for before this point is dropped (T-073b)
      subjectId = null;
      formEl.innerHTML = '';
      respEl.innerHTML = '';
    }
    function clearAll() {
      openToken++;   // an answer for a form that was asked for before this point is dropped
      sugEl.innerHTML = '';
      clearForm();
      bundleText = null;
    }

    function onFile() {
      var my = ++token, stale = function () { return my !== token; };
      var file = fileEl.files && fileEl.files[0];
      clearAll();
      if (!file) { setStatus(''); return Promise.resolve(); }
      setStatus('Reading the file…');
      return Promise.resolve().then(function () { return file.text(); }).then(function (text) {
        if (stale()) return;
        var p = parseBundleText(text, { maxBytes: opts.maxBytes });
        if (!p.ok) { setStatus(p.error.message); return; }
        bundleText = text;
        setStatus('Checking the file…');
        return Promise.resolve().then(function () {
          return opts.fetch('/suggest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text });
        }).then(function (res) {
          return res.text().then(function (body) { return { status: res.status, body: body }; });
        }).then(function (r) { return r; }, function () { return null; }).then(function (r) {
          if (stale()) return;
          if (r === null) { setStatus(UNREACHABLE); return; }
          if (r.status !== 200) { setStatus(serverMessage(r.body, r.status)); return; }
          var j; try { j = JSON.parse(r.body); } catch (e) { j = null; }
          sugEl.innerHTML = suggestionsHtml(suggestionsView(j));
          setStatus('Done.');
        });
      }, function () { if (!stale()) setStatus('The file could not be read.'); }).catch(function () { if (!stale()) setStatus('Something went wrong on this page.'); });
    }

    // ---- wiring part 2: open a suggestion -> prefill -> questionnaire -> form (T-072d5, F-041) ----
    function ask(send) {   // send() makes one request with a literal "/..." path (the F-037 rule) -> { status, body }, or null when the server cannot be reached (never rejects)
      return Promise.resolve().then(send).then(function (res) {
        return res.text().then(function (body) { return { status: res.status, body: body }; });
      }).then(function (r) { return r; }, function () { return null; });
    }
    function parsed(body) { var j; try { j = JSON.parse(body); } catch (e) { j = null; } return j; }

    // T-073b, F-044: after a response is built, ask the server to extract Observations and offer them as a local data: link
    function offerObservations(resp, formId, ver) {
      var my = ++exToken, subject = subjectId;
      function say(t) { if (my === exToken) respEl.innerHTML = '<p class="vcf-note">' + esc(t) + '</p>'; }
      respEl.innerHTML = '';
      if (typeof subject !== 'string' || subject === '') { say(NO_SUBJECT); return Promise.resolve(); }
      return ask(function () {
        return opts.fetch('/extract?formId=' + encodeURIComponent(formId) + (typeof ver === 'number' ? '&version=' + ver : '') + '&subject=' + encodeURIComponent('Patient/' + subject),
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(resp) });
      }).then(function (r) {
        if (my !== exToken) return;
        if (r === null) { say(UNREACHABLE); return; }
        if (r.status !== 200) { say(serverMessage(r.body, r.status)); return; }
        var j = parsed(r.body);
        if (!isObj(j) || j.status !== 'ok' || !isObj(j.bundle)) { say(NO_OBS); return; }
        var skipped = Array.isArray(j.skipped) ? j.skipped.length : 0;
        respEl.innerHTML = '<p><a class="vcf-download-obs" download="observations-' + esc(String(formId).replace(/[^A-Za-z0-9._-]/g, '-')) + '.json" href="data:application/json;charset=utf-8,' +
          encodeURIComponent(JSON.stringify(j.bundle, null, 2)) + '">Download Observations (local file)</a></p>' +
          (skipped ? '<p class="vcf-note">' + esc(skipped + (skipped === 1 ? ' item was' : ' items were') + ' not extracted.') + '</p>' : '');
      }).catch(function () { say('Something went wrong on this page.'); });
    }

    function openForm(sel) {
      var my = ++openToken, stale = function () { return my !== openToken; };
      clearForm();
      var text = bundleText;
      if (text === null || !isObj(sel) || typeof sel.formId !== 'string' || sel.formId === '') return Promise.resolve();
      var rend = isObj(opts.renderer) ? opts.renderer : (typeof VCFRenderer !== 'undefined' ? VCFRenderer : null);
      if (!rend || typeof rend.mount !== 'function') { setStatus('The form display is not available on this page.'); return Promise.resolve(); }
      setStatus('Opening the form…');
      var vm = null, shown = false;
      return ask(function () {
        return opts.fetch('/prefill?formId=' + encodeURIComponent(sel.formId) + (typeof sel.formVersion === 'number' ? '&version=' + sel.formVersion : ''),
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text });
      }).then(function (pr) {
        if (stale()) return;
        if (pr === null) { setStatus(UNREACHABLE); return; }
        if (pr.status !== 200) { setStatus(serverMessage(pr.body, pr.status)); return; }
        var j = parsed(pr.body);
        if (!isObj(j)) { setStatus('The server answered in a way this page does not understand.'); return; }
        vm = prefillView(j);
        subjectId = typeof j.patientId === 'string' && j.patientId !== '' ? j.patientId : null;
        var ver = isObj(j.form) && typeof j.form.version === 'number' ? j.form.version : sel.formVersion;   // the version the prefill really used
        // /prefill returns only the canonical of the form, so the Questionnaire itself comes from its own route
        return ask(function () {
          return opts.fetch('/forms/' + encodeURIComponent(sel.formId) + '/questionnaire' + (typeof ver === 'number' ? '?version=' + ver : ''), { method: 'GET' });
        }).then(function (qa) {
          if (stale()) return;
          if (qa === null) { setStatus(UNREACHABLE); return; }
          if (qa.status !== 200) { setStatus(serverMessage(qa.body, qa.status)); return; }
          var qr = parsed(qa.body);
          if (!isObj(qr)) { setStatus('The server answered in a way this page does not understand.'); return; }
          var ro = vm.status === 'ok' ? rendererOptions(vm) : { values: {}, notes: {} };   // an unusable answer gives an empty form, never guessed values
          formEl.innerHTML = prefillSummaryHtml(vm) + '<div class="vcf-mount"></div>';
          var holder = formEl.querySelector('.vcf-mount');
          try {
            rend.mount(holder, qr, { values: ro.values, notes: ro.notes, onResponse: function (resp) { setStatus('Response ready. Saved nowhere: use the download link.'); return offerObservations(resp, sel.formId, ver); } });
            shown = true;
          } catch (e) {
            clearForm();   // no half-built form
            setStatus('The form could not be shown' + (e && e.name === 'RendererError' && typeof e.code === 'string' ? ' (' + e.code + '): ' + String(e.message) : '.'));
            return;
          }
          setStatus(vm.status === 'ok' && vm.rows.length ? 'Form ready. Prefilled values are listed above (please check them).' : 'Form ready. Nothing was prefilled.');
        });
      }).catch(function () { if (!stale()) { if (!shown) clearForm(); setStatus('Something went wrong on this page.'); } });
    }
    var onOpen = typeof opts.onOpen === 'function' ? opts.onOpen : openForm;

    function onClick(ev) {
      var t = ev && ev.target;
      while (t && !(typeof t.getAttribute === 'function' && t.getAttribute('data-form-id') !== null)) t = t.parentNode;
      if (!t || bundleText === null) return;
      var v = t.getAttribute('data-form-version');
      return onOpen({ formId: t.getAttribute('data-form-id'), formVersion: /^[0-9]+$/.test(v || '') ? Number(v) : v, bundleText: bundleText });
    }

    return { start: function () { fileEl.addEventListener('change', onFile); sugEl.addEventListener('click', onClick); } };
  }

  function start(doc) {
    if (!doc || typeof doc.getElementById !== 'function' || typeof fetch !== 'function') return;
    createFillApp({ doc: doc, fetch: fetch.bind(typeof window !== 'undefined' ? window : undefined) }).start();
  }
  return { start: start, createFillApp: createFillApp, parseBundleText: parseBundleText, suggestionsView: suggestionsView, suggestionsHtml: suggestionsHtml,
    prefillView: prefillView, prefillSummaryHtml: prefillSummaryHtml, rendererOptions: rendererOptions };
});

/* VCF form builder page (T-034). Plain browser JS; also require-able for tests.
 * The server builds and validates (src/forms/builder.js); this page only collects the spec. Server text is set with textContent only.
 *   toItem(fields, items) -> a builder item;  toSpec(header, items) -> a builder spec;  createBuilderApp({ doc, fetch }).start()
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.VCFBuilder = factory(); if (root.document) root.VCFBuilder.createBuilderApp({ doc: root.document, fetch: root.fetch.bind(root) }).start(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var SYSTEM_KIND = { 'http://loinc.org': 'measurement', 'http://www.nlm.nih.gov/research/umls/rxnorm': 'drug', 'http://snomed.info/sct': 'other' };
  var trim = function (v) { return String(v === undefined || v === null ? '' : v).trim(); };

  function answerFor(target, op, text) {
    if (op === 'exists' || (target && target.type === 'boolean')) return text === 'true' ? true : text === 'false' ? false : text;
    if (target && (target.type === 'decimal' || target.type === 'integer') && text !== '' && isFinite(Number(text))) return Number(text);
    return text;
  }

  // Empty fields are left out; anything wrong is kept, so the server's validator can say what is wrong.
  function toItem(f, items) {
    var it = { linkId: trim(f.linkId), text: trim(f.text), type: f.type, kind: f.kind, concept: { code: trim(f.code) } };
    if (trim(f.system)) it.concept.system = trim(f.system);
    if (trim(f.unit)) it.unit = trim(f.unit);
    if (f.required) it.required = true;
    if (f.type === 'choice') it.options = String(f.options || '').split('\n').map(trim).filter(Boolean).map(function (line) {
      var at = line.indexOf('=');
      return at < 0 ? { code: line } : { code: trim(line.slice(0, at)), display: trim(line.slice(at + 1)) };
    });
    if (f.whenQuestion) {
      var target = items.filter(function (x) { return x.linkId === f.whenQuestion; })[0];
      it.enableWhen = [{ question: f.whenQuestion, operator: f.whenOperator, answer: answerFor(target, f.whenOperator, trim(f.whenAnswer)) }];
    }
    return it;
  }

  function toSpec(h, items) {
    return { id: trim(h.id), title: trim(h.title), version: Number(h.version), createdBy: trim(h.createdBy), items: items };
  }

  function createBuilderApp(opts) {
    var doc = opts.doc, el = function (id) { return doc.getElementById(id); };
    var items = [], token = 0;
    var renderer = opts.renderer || (typeof VCFRenderer !== 'undefined' ? VCFRenderer : null);
    var FIELDS = { linkId: 'i-link', text: 'i-text', type: 'i-type', kind: 'i-kind', code: 'i-code', system: 'i-system', unit: 'i-unit', options: 'i-options', whenQuestion: 'i-when-q', whenOperator: 'i-when-op', whenAnswer: 'i-when-a' };

    function node(tag, text) { var n = doc.createElement(tag); if (text !== undefined) n.textContent = text; return n; }
    function button(text, fn) { var b = node('button', text); b.type = 'button'; b.addEventListener('click', fn); return b; }
    function status(text) { el('status').textContent = text; }
    // any change makes the shown preview and errors out of date, and drops answers still in flight
    function reset() { token++; el('preview').textContent = ''; el('rendered').textContent = ''; el('errors').textContent = ''; status(''); }

    function drawItems() {
      var list = el('items'), when = el('i-when-q');
      list.textContent = ''; when.textContent = '';
      var none = node('option', '(always shown)'); none.value = ''; when.appendChild(none);
      items.forEach(function (it, i) {
        var li = node('li', it.linkId + ': ' + it.text + ' (' + it.type + ', code ' + it.concept.code + (it.unit ? ', ' + it.unit : '') + ') ');
        li.appendChild(button('Remove', function () { items.splice(i, 1); reset(); drawItems(); }));
        list.appendChild(li);
        var o = node('option', it.linkId); o.value = it.linkId; when.appendChild(o);
      });
      when.value = '';
    }

    function addItem() {
      var f = {};
      Object.keys(FIELDS).forEach(function (k) { f[k] = el(FIELDS[k]).value; });
      f.required = el('i-required').checked;
      reset();
      items.push(toItem(f, items));
      ['i-link', 'i-text', 'i-code', 'i-system', 'i-unit', 'i-options', 'i-when-a'].forEach(function (id) { el(id).value = ''; });
      el('i-required').checked = false;
      drawItems();
    }

    // -> { status, body } or null when the server cannot be reached or did not answer with JSON
    function call(method, url, body) {
      var init = { method: method };
      if (body !== undefined) { init.headers = { 'Content-Type': 'application/json' }; init.body = JSON.stringify(body); }
      return Promise.resolve().then(function () { return opts.fetch(url, init); }).then(function (r) {
        return r.json().then(function (j) { return { status: r.status, body: j }; });
      }).catch(function () { return null; });
    }

    function showFailure(r) {
      if (r === null) { status('Cannot reach the VCF server.'); return; }
      if (r.status === 404) { status('Authoring is off. Start the server with --allow-authoring.'); return; }
      var e = (r.body && r.body.error) || {};
      status(e.message && !e.errors ? e.message : 'The form has problems.');
      (e.errors || []).forEach(function (x) {
        var m = /items?\[(\d+)\]/.exec(String(x.path)), it = m && items[Number(m[1])];
        el('errors').appendChild(node('li', (it ? 'Item "' + it.linkId + '": ' : '') + x.message + ' (' + x.path + ')'));
      });
    }

    function check(save) {
      reset();
      var my = token;
      var spec = toSpec({ id: el('f-id').value, title: el('f-title').value, version: el('f-version').value, createdBy: el('f-by').value }, items);
      status('Checking…');
      return call('POST', '/authoring/build', spec).then(function (r) {
        if (my !== token) return;
        if (r === null || r.status !== 200) return showFailure(r);
        var form = r.body.form;
        el('preview').textContent = JSON.stringify(form, null, 2);
        if (renderer) {
          try { renderer.mount(el('rendered'), form.questionnaire); }
          catch (e) { el('rendered').textContent = 'The preview cannot be shown: ' + e.message; }
        }
        if (!save) { status('The form passes the checks. Not saved.'); return; }
        return call('PUT', '/authoring/forms/' + encodeURIComponent(form.id), form).then(function (s) {
          if (my !== token) return;
          if (s === null || s.status !== 200) return showFailure(s);
          status('Saved ' + s.body.saved);
        });
      });
    }

    function search() {
      var list = el('s-results'), q = trim(el('s-q').value);
      list.textContent = '';
      if (!q) return Promise.resolve();
      return call('GET', '/authoring/concepts?q=' + encodeURIComponent(q)).then(function (r) {
        if (r === null || r.status !== 200) return showFailure(r);
        list.textContent = '';
        if (!r.body.concepts.length) list.appendChild(node('li', 'No concept found in the demo list.'));
        r.body.concepts.forEach(function (c) {
          var li = node('li', c.display + ' (' + c.code + ', ' + c.system + ', ' + c.status + ') ');
          li.appendChild(button('Use', function () {
            el('i-code').value = c.code; el('i-system').value = c.system; el('i-text').value = c.display;
            el('i-kind').value = SYSTEM_KIND[c.system] || 'other';
          }));
          list.appendChild(li);
        });
      });
    }

    return {
      start: function () {
        el('s-go').addEventListener('click', search);
        el('i-add').addEventListener('click', addItem);
        el('b-check').addEventListener('click', function () { return check(false); });
        el('b-save').addEventListener('click', function () { return check(true); });
        ['f-id', 'f-title', 'f-version', 'f-by'].forEach(function (id) { el(id).addEventListener('input', reset); });
        drawItems();
      }
    };
  }

  return { toItem: toItem, toSpec: toSpec, createBuilderApp: createBuilderApp };
});

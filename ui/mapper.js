/* VCF relationship mapper page (T-052a). Plain browser JS; also require-able for tests.
 * Creates draft or proposed relationships only (the server has no review route, F-033). Server text is set with textContent only.
 *   toSpec(fields, triggers) -> a creation spec;  filterRows(rows, filter) -> rows;  createMapperApp({ doc, fetch }).start()
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.VCFMapper = factory(); if (root.document) root.VCFMapper.createMapperApp({ doc: root.document, fetch: root.fetch.bind(root) }).start(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var trim = function (v) { return String(v === undefined || v === null ? '' : v).trim(); };

  function toSpec(f, triggers) {
    var rules = [], when;
    if (trim(f.doneDays)) rules.push({ not: { op: 'form-completed', formId: f.formId, withinDays: Number(f.doneDays) } });
    if (trim(f.recentDays) || trim(f.recentConcept)) rules.push({ not: { op: 'recency', concept: trim(f.recentConcept), state: 'within', days: Number(f.recentDays) } });
    if (rules.length) when = rules.length === 1 ? rules[0] : { all: rules };
    var spec = {
      id: trim(f.id), status: f.status, trigger: { anyOf: triggers.slice() }, form: { id: f.formId, version: Number(f.formVersion) },
      context: trim(f.setting) ? { setting: trim(f.setting) } : {}, rationale: trim(f.rationale),
      evidence: f.evidenceType || trim(f.evidenceRef) ? [{ type: f.evidenceType, ref: trim(f.evidenceRef) }] : [],
      provenance: { source: 'VCF relationship mapper (synthetic)' }, createdBy: trim(f.createdBy)
    };
    if (when) spec.trigger.when = when;
    return spec;
  }

  // View filter only: it never changes a relationship.
  function filterRows(rows, v) {
    var form = trim(v.form).toLowerCase(), concept = trim(v.concept).toLowerCase();
    return rows.filter(function (row) {
      var r = row.relationship;
      return (!v.reviewedOnly || r.status === 'reviewed') && (!v.status || r.status === v.status) && (!v.origin || r.origin === v.origin) &&
        (!form || r.form.id.toLowerCase().indexOf(form) >= 0) && (!concept || r.trigger.anyOf.some(function (c) { return c.toLowerCase().indexOf(concept) >= 0; }));
    });
  }

  function createMapperApp(opts) {
    var doc = opts.doc, el = function (id) { return doc.getElementById(id); };
    var triggers = [], rows = [], forms = [];

    function node(tag, text) { var n = doc.createElement(tag); if (text !== undefined) n.textContent = text; return n; }
    function button(text, fn) { var b = node('button', text); b.type = 'button'; b.addEventListener('click', fn); return b; }
    function status(text) { el('status').textContent = text; }

    // -> { status, body } or null when the server cannot be reached or did not answer with JSON
    function call(method, url, body) {
      var init = { method: method };
      if (body !== undefined) { init.headers = { 'Content-Type': 'application/json' }; init.body = JSON.stringify(body); }
      return Promise.resolve().then(function () { return opts.fetch(url, init); }).then(function (r) {
        return r.json().then(function (j) { return { status: r.status, body: j }; });
      }).catch(function () { return null; });
    }
    function showFailure(r) {
      el('errors').textContent = '';
      if (r === null) { status('Cannot reach the VCF server.'); return; }
      if (r.status === 404) { status('Authoring is off. Start the server with --allow-authoring.'); return; }
      var e = (r.body && r.body.error) || {};
      status(e.message || 'The request was refused.');
      (e.errors || []).forEach(function (x) { el('errors').appendChild(node('li', x.message + ' (' + x.path + ')')); });
    }

    function drawTriggers() {
      var list = el('triggers');
      list.textContent = '';
      triggers.forEach(function (id, i) {
        var li = node('li', id + ' ');
        li.appendChild(button('Remove', function () { triggers.splice(i, 1); drawTriggers(); }));
        list.appendChild(li);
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
          var id = c.system + '|' + c.code, li = node('li', c.display + ' (' + id + ', ' + c.status + ') ');
          li.appendChild(button('Add as trigger', function () { if (triggers.indexOf(id) < 0) triggers.push(id); drawTriggers(); }));
          list.appendChild(li);
        });
      });
    }

    function drawList() {
      var shown = filterRows(rows, { reviewedOnly: el('v-reviewed').checked, status: el('v-status').value, origin: el('v-origin').value, form: el('v-form').value, concept: el('v-concept').value });
      var list = el('list');
      list.textContent = '';
      shown.forEach(function (row) {
        var r = row.relationship;
        list.appendChild(node('li', r.id + ' v' + r.version + ' [' + r.status + ', ' + r.origin + '] ' + r.trigger.anyOf.join(' or ') + ' -> ' + r.form.id + (r.trigger.when ? ' (with conditions)' : '')));
      });
      el('v-count').textContent = shown.length + ' of ' + rows.length + ' shown.';
    }

    function load() {
      return call('GET', '/relationships').then(function (r) {
        if (r === null || r.status !== 200) { rows = []; drawList(); return showFailure(r); }
        rows = r.body.relationships;
        drawList();
        if (!r.body.demo) el('v-count').textContent += ' Draft and proposed are hidden: start the server with --demo to list them.';
      });
    }
    function loadForms() {
      return call('GET', '/forms').then(function (r) {
        if (r === null || r.status !== 200) return showFailure(r);
        forms = r.body.forms;
        var select = el('r-form');
        select.textContent = '';
        forms.forEach(function (f) { var o = node('option', f.title + ' (' + f.id + ' v' + f.version + ', ' + f.status + ')'); o.value = f.id; select.appendChild(o); });
        if (!forms.length) status('No form is available. Start the server with --demo, or release a form first.');
      });
    }

    function save() {
      var val = function (id) { return el(id).value; };
      var form = forms.filter(function (f) { return f.id === val('r-form'); })[0];
      el('errors').textContent = '';
      if (!form) { status('Choose a form first.'); return Promise.resolve(); }
      var spec = toSpec({
        id: val('r-id'), status: val('r-status'), formId: form.id, formVersion: form.version, doneDays: val('r-done'), recentDays: val('r-days'), recentConcept: val('r-concept'),
        setting: val('r-setting'), rationale: val('r-why'), evidenceType: val('r-etype'), evidenceRef: val('r-eref'), createdBy: val('r-by')
      }, triggers);
      status('Saving…');
      el('r-save').disabled = true;
      return call('POST', '/authoring/relationships', spec).then(function (r) {
        el('r-save').disabled = false;
        if (r === null || r.status !== 201) return showFailure(r);
        status('Saved ' + r.body.saved);
        return load();
      });
    }

    return {
      start: function () {
        el('s-go').addEventListener('click', search);
        el('r-save').addEventListener('click', save);
        el('v-refresh').addEventListener('click', load);
        ['v-reviewed', 'v-status', 'v-origin'].forEach(function (id) { el(id).addEventListener('change', drawList); });
        ['v-form', 'v-concept'].forEach(function (id) { el(id).addEventListener('input', drawList); });
        return Promise.all([loadForms(), load()]);
      }
    };
  }

  return { toSpec: toSpec, filterRows: filterRows, createMapperApp: createMapperApp };
});

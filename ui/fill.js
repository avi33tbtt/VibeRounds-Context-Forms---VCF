/* VCF fill page (T-072d, decision F-037): plain browser JS, no libraries, no inline code.
 *
 * One file, two homes: loaded as a plain <script> in the browser (global `VCFFill`) and required by Node tests.
 * Shape (F-037): a pure core (no DOM, no network, no clock) plus a thin wiring part that takes `doc` and `fetch`
 * as arguments, so Node can test it with a real server and a tiny fake `doc`. Tests live in src/ui/ui-check.js, not here.
 *
 *   start(doc)                      no-op until T-072d4 (wiring) and d5
 *   parseBundleText(text, opts?)    -> { ok, bundle? , error? { code, message } }   never throws (T-072d2)
 *       opts.maxBytes (default 1,000,000, the server's limit); codes: not-text, empty, too-big, not-json, not-an-object, not-a-bundle
 *   suggestionsView(result)         -> view model of a POST /suggest result (T-072d2, F-038)
 *       { kind: 'suggestions' | 'none' | 'insufficient-context', reason, asOf, demo, cards[], suppressed[], gaps[], skipped[] }
 *   suggestionsHtml(vm)             -> escaped HTML for #vcf-suggestions (a DEMO label first on a demo card, one "Open form" button per card)
 *
 * Rules that bind this file: no eval, no inline script, no storage or cookies, only relative "/..." fetches,
 * every string from the server escaped or set with textContent. Fixed page wording avoids the order-like words
 * (src/runtime/explain.js `orderLikeWords`), so the page only says "consider / available" things.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VCFFill = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var MAX_BYTES = 1000000;   // the server's own limit for a posted Bundle (docs/API.md)
  var DEMO_LABEL = 'DEMO';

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

  function start(doc) { void doc; }
  return { start: start, parseBundleText: parseBundleText, suggestionsView: suggestionsView, suggestionsHtml: suggestionsHtml };
});

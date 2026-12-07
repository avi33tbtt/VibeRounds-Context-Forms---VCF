/* VCF form renderer (T-036, decision F-009: minimal in-house renderer, no library, no network).
 *
 * One file, two homes: it is loaded as a plain <script> in the browser (global `VCFRenderer`) and required by Node tests.
 * The core is pure (no DOM, no clock, no network); only `mount` touches the DOM, and only through the element it is given.
 * It handles VCF's closed v1 item subset (F-018) and nothing else; anything outside it is refused, never guessed.
 *
 *   renderHtml(q, opts?)                      -> HTML string (escaped, deterministic)
 *   mount(root, q, opts?)                     -> attaches the form to a DOM element: live enableWhen, submit -> QuestionnaireResponse (local only)
 *     opts.values { [linkId]: string }        initial control values (T-072b, e.g. prefill); same raw format as below; items stay editable
 *     opts.notes  { [linkId]: string }        a note shown under the label of an item (e.g. where a prefilled value came from); escaped text
 *     Both are checked: an unknown linkId, a group/display item, a non-string, or a choice/boolean value that is not an option is refused.
 *   visibility(q, raw, opts?)                 -> { [linkId]: boolean }   which items are enabled for the given raw answers
 *   buildResponse(q, raw, { authored, status?, id?, subject?, utcOffset? }) -> { ok, errors, response }
 *   validateResponse(q, qr)                   -> { ok, errors: [{ code, path, message }] }   structural check of a QuestionnaireResponse
 *   checkSubset(q)                            -> throws RendererError if the Questionnaire is outside the supported subset
 *
 * `raw` is what a form produces: { [linkId]: string } (empty string = not answered). Choice values are "system|code",
 * booleans "true"/"false", dateTime either a full ISO value or a local "YYYY-MM-DDTHH:mm" (then `utcOffset` is required).
 * The response canonical is `<questionnaire.url>|<questionnaire.version>`, which is what the runtime reads (src/runtime/context.js).
 * Tests: src/render/render-check.js (kept out of this file so the browser does not download test code).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VCFRenderer = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var UNIT_EXT = 'http://hl7.org/fhir/StructureDefinition/questionnaire-unit';
  var TYPES = ['group', 'display', 'boolean', 'decimal', 'integer', 'date', 'dateTime', 'string', 'text', 'choice', 'quantity'];
  var OPERATORS = ['exists', '=', '!=', '>', '<', '>=', '<='];
  var ANSWER_KEYS = ['answerBoolean', 'answerDecimal', 'answerInteger', 'answerDate', 'answerDateTime', 'answerString', 'answerCoding', 'answerQuantity'];
  var VALUE_KEY = { boolean: 'valueBoolean', decimal: 'valueDecimal', integer: 'valueInteger', date: 'valueDate', dateTime: 'valueDateTime', string: 'valueString', text: 'valueString', choice: 'valueCoding', quantity: 'valueQuantity' };
  var RESPONSE_STATUSES = ['in-progress', 'completed', 'amended', 'entered-in-error', 'stopped'];
  var EXPRESSION_EXT = /^http:\/\/hl7\.org\/fhir\/uv\/sdc\/StructureDefinition\/sdc-questionnaire-[A-Za-z]*[Ee]xpression$/;
  var BANNER = 'Prototype. Synthetic data only. Not for clinical use.';

  function RendererError(code, message) { var e = new Error(message); e.name = 'RendererError'; e.code = code; return e; }
  var has = function (o, k) { return Object.prototype.hasOwnProperty.call(o, k); };
  var isObj = function (x) { return x !== null && typeof x === 'object' && !Array.isArray(x); };
  var isStr = function (x) { return typeof x === 'string' && x.length > 0; };
  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  var esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return ESC[c]; }); };

  // ---- the supported subset ------------------------------------------------------------------------------------------
  function checkSubset(q) {
    if (!isObj(q) || q.resourceType !== 'Questionnaire') throw RendererError('not-a-questionnaire', 'not a FHIR Questionnaire');
    if (!isStr(q.url) || !isStr(q.version)) throw RendererError('no-canonical', 'a Questionnaire needs url and version');
    if (!Array.isArray(q.item)) throw RendererError('no-items', 'a Questionnaire needs an item array');
    var seen = {};
    (function walk(items, where) {
      items.forEach(function (it, i) {
        var at = where + '.item[' + i + ']';
        if (!isObj(it) || !isStr(it.linkId)) throw RendererError('bad-item', at + ': linkId is required');
        if (has(seen, it.linkId)) throw RendererError('duplicate-link-id', at + ': duplicate linkId "' + it.linkId + '"');
        seen[it.linkId] = true;
        if (TYPES.indexOf(it.type) < 0) throw RendererError('unsupported-type', at + ': item type "' + it.type + '" is not supported in v1');
        if (it.repeats === true) throw RendererError('unsupported-repeats', at + ': repeating items are not supported in v1');
        if (has(it, 'answerValueSet')) throw RendererError('unsupported-valueset', at + ': answerValueSet is not supported in v1');
        (it.extension || []).forEach(function (e) { if (isObj(e) && typeof e.url === 'string' && EXPRESSION_EXT.test(e.url)) throw RendererError('unsupported-expression', at + ': expression extensions are not supported in v1'); });
        if (it.type === 'choice') {
          if (!Array.isArray(it.answerOption) || !it.answerOption.length || !it.answerOption.every(function (o) { return isObj(o) && isObj(o.valueCoding) && isStr(o.valueCoding.code); })) throw RendererError('bad-options', at + ': a choice item needs inline answerOption entries with valueCoding');
        } else if (has(it, 'answerOption')) throw RendererError('bad-options', at + ': answerOption is only allowed on choice items');
        (it.enableWhen || []).forEach(function (w) {
          var ak = isObj(w) ? Object.keys(w).filter(function (k) { return k.indexOf('answer') === 0; }) : [];
          if (!isObj(w) || !isStr(w.question) || OPERATORS.indexOf(w.operator) < 0 || ak.length !== 1 || ANSWER_KEYS.indexOf(ak[0]) < 0) throw RendererError('bad-enable-when', at + ': malformed enableWhen');
        });
        if (it.type === 'group' || it.type === 'display') { if (it.type === 'group' && it.item !== undefined && !Array.isArray(it.item)) throw RendererError('bad-item', at + ': item must be an array'); }
        else if (it.item !== undefined) throw RendererError('bad-item', at + ': only groups can have child items');
        if (Array.isArray(it.item)) walk(it.item, at);
      });
    })(q.item, '$');
  }

  // flat index in document order: { list: [{ item, parent, depth, n }], byId }
  function indexOf(q) {
    var list = [], byId = {};
    (function walk(items, parent, depth) {
      items.forEach(function (it) {
        var e = { item: it, parent: parent, depth: depth, n: list.length };
        list.push(e); byId[it.linkId] = e;
        if (Array.isArray(it.item)) walk(it.item, e, depth + 1);
      });
    })(q.item, null, 0);
    return { list: list, byId: byId };
  }
  function unitOf(it) {
    var e = (it.extension || []).filter(function (x) { return x && x.url === UNIT_EXT && isObj(x.valueCoding); })[0];
    return e ? e.valueCoding : null;
  }

  // initial values and notes (T-072b): checked before anything is rendered, never guessed
  function initialOf(q, ix, opts) {
    var out = { values: {}, notes: {} };
    ['values', 'notes'].forEach(function (kind) {
      var m = opts[kind];
      if (m === undefined) return;
      if (!isObj(m)) throw RendererError('bad-' + kind, 'opts.' + kind + ' must be an object of linkId -> string');
      Object.keys(m).forEach(function (k) {
        var e = has(ix.byId, k) ? ix.byId[k] : null;
        if (!e) throw RendererError('unknown-link-id', 'opts.' + kind + ': linkId \"' + k + '\" is not in the questionnaire');
        if (e.item.type === 'group' || e.item.type === 'display') throw RendererError('not-a-question', 'opts.' + kind + ': \"' + k + '\" is a ' + e.item.type + ' item');
        if (typeof m[k] !== 'string') throw RendererError('bad-' + kind, 'opts.' + kind + ': the value for \"' + k + '\" must be a string');
        if (kind === 'values' && m[k] !== '') {
          var it = e.item;
          if (it.type === 'boolean' && m[k] !== 'true' && m[k] !== 'false') throw RendererError('bad-initial-value', 'opts.values: \"' + k + '\" must be \"true\" or \"false\"');
          if (it.type === 'choice' && !it.answerOption.some(function (o) { return (o.valueCoding.system || '') + '|' + o.valueCoding.code === m[k]; })) throw RendererError('bad-initial-value', 'opts.values: \"' + k + '\" is not one of the listed options');
        }
        out[kind][k] = m[k];
      });
    });
    return out;
  }

  // ---- values --------------------------------------------------------------------------------------------------------
  function validDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s); if (!m) return false;
    var y = +m[1], mo = +m[2], d = +m[3], t = new Date(Date.UTC(y, mo - 1, d)); t.setUTCFullYear(y);
    return mo >= 1 && mo <= 12 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
  }
  var DT_FULL = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
  function validDateTime(s) {
    var m = DT_FULL.exec(s); if (!m) return false;
    if (!validDate(m[1]) || +m[2] > 23 || +m[3] > 59 || (m[4] !== undefined && +m[4] > 59)) return false;
    if (m[5] !== 'Z') { var z = /^[+-](\d{2}):(\d{2})$/.exec(m[5]); if (+z[1] > 14 || +z[2] > 59) return false; }
    return true;
  }
  var NUM = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
  var isFiniteNum = function (x) { return typeof x === 'number' && isFinite(x); };

  // raw string -> { empty } | { answer: {value[x]: ...} } | { error: { code, message } }
  function parseRaw(it, raw, utcOffset) {
    if (raw === undefined || raw === null) return { empty: true };
    if (typeof raw !== 'string') return { error: { code: 'bad-value', message: 'the value must be text' } };
    if (!raw.trim()) return { empty: true };
    var bad = function (m) { return { error: { code: 'bad-value', message: m } }; };
    switch (it.type) {
      case 'boolean': return raw === 'true' ? { answer: { valueBoolean: true } } : raw === 'false' ? { answer: { valueBoolean: false } } : bad('choose Yes or No');
      case 'decimal': { var s = raw.trim(); if (!NUM.test(s) || !isFinite(Number(s))) return bad('enter a number'); return { answer: { valueDecimal: Number(s) } }; }
      case 'integer': { var t = raw.trim(); if (!/^[+-]?\d+$/.test(t) || !Number.isSafeInteger(Number(t))) return bad('enter a whole number'); return { answer: { valueInteger: Number(t) } }; }
      case 'date': return validDate(raw.trim()) ? { answer: { valueDate: raw.trim() } } : bad('enter a date as YYYY-MM-DD');
      case 'dateTime': {
        var v = raw.trim();
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(v)) {
          if (typeof utcOffset !== 'string' || !/^(Z|[+-]\d{2}:\d{2})$/.test(utcOffset)) return { error: { code: 'timezone-required', message: 'a local date and time needs a time zone offset' } };
          v = (v.length === 16 ? v + ':00' : v) + utcOffset;
        }
        return validDateTime(v) ? { answer: { valueDateTime: v } } : bad('enter a valid date and time');
      }
      case 'string': case 'text': return { answer: { valueString: raw } };
      case 'choice': {
        var opt = it.answerOption.filter(function (o) { var c = o.valueCoding; return (c.system || '') + '|' + c.code === raw; })[0];
        return opt ? { answer: { valueCoding: JSON.parse(JSON.stringify(opt.valueCoding)) } } : bad('choose one of the listed options');
      }
      case 'quantity': {
        var n = raw.trim(); if (!NUM.test(n) || !isFinite(Number(n))) return bad('enter a number');
        var u = unitOf(it), qv = { value: Number(n) };
        if (u) { if (u.display || u.code) qv.unit = u.display || u.code; if (u.system) qv.system = u.system; if (u.code) qv.code = u.code; }
        return { answer: { valueQuantity: qv } };
      }
    }
    return { error: { code: 'bad-value', message: 'this item cannot be answered' } };
  }

  // ---- enableWhen (R4 semantics for the v1 operators) ---------------------------------------------------------------
  function kindOf(a) { var k = Object.keys(a).filter(function (x) { return x.indexOf('value') === 0; })[0]; return k ? { kind: k.slice(5), v: a[k] } : null; }
  function numeric(x) { return x.kind === 'Decimal' || x.kind === 'Integer' ? x.v : x.kind === 'Quantity' && isObj(x.v) ? x.v.value : null; }
  function stamp(x) { return x.kind === 'Date' || x.kind === 'DateTime' ? Date.parse(x.v) : null; }
  function compare(op, actual, wantKind, wantV) {
    var a = kindOf(actual), w = { kind: wantKind, v: wantV };
    if (!a) return false;
    var an = numeric(a), wn = numeric(w), at = stamp(a), wt = stamp(w), ord;
    if (an !== null && wn !== null) ord = an < wn ? -1 : an > wn ? 1 : 0;
    else if (at !== null && wt !== null && !isNaN(at) && !isNaN(wt)) ord = at < wt ? -1 : at > wt ? 1 : 0;
    else if (a.kind === 'Coding' && w.kind === 'Coding') { var same = a.v.code === w.v.code && (!w.v.system || a.v.system === w.v.system); return op === '=' ? same : op === '!=' ? !same : false; }
    else if (a.kind === w.kind && (a.kind === 'Boolean' || a.kind === 'String')) { ord = a.v === w.v ? 0 : 1; return op === '=' ? ord === 0 : op === '!=' ? ord !== 0 : false; }
    else return false;
    return op === '=' ? ord === 0 : op === '!=' ? ord !== 0 : op === '>' ? ord > 0 : op === '<' ? ord < 0 : op === '>=' ? ord >= 0 : op === '<=' ? ord <= 0 : false;
  }
  // answers: { [linkId]: {value[x]} }. An item is enabled if its parent is, and its enableWhen holds. A hidden item has no answer for others.
  function enabledMap(q, answers) {
    var ix = indexOf(q), memo = {}, busy = {};
    function enabled(id) {
      if (has(memo, id)) return memo[id];
      if (busy[id]) return false;                       // a cycle in enableWhen: never enabled, never a hang
      busy[id] = true;
      var e = ix.byId[id], it = e.item, ok = !e.parent || enabled(e.parent.item.linkId);
      if (ok && it.enableWhen && it.enableWhen.length) {
        var results = it.enableWhen.map(function (w) {
          var target = ix.byId[w.question], ans = target && enabled(w.question) && has(answers, w.question) ? answers[w.question] : null;
          var ak = Object.keys(w).filter(function (k) { return k.indexOf('answer') === 0; })[0];
          if (w.operator === 'exists') return (!!ans) === (w[ak] === true);
          return ans ? compare(w.operator, ans, ak.slice(6), w[ak]) : false;
        });
        ok = it.enableBehavior === 'all' ? results.every(Boolean) : results.some(Boolean);
      }
      busy[id] = false; memo[id] = ok; return ok;
    }
    var out = {};
    ix.list.forEach(function (e) { out[e.item.linkId] = enabled(e.item.linkId); });
    return out;
  }
  function answersFromRaw(q, raw, utcOffset) {
    var ix = indexOf(q), answers = {}, errs = {};
    ix.list.forEach(function (e) {
      var t = e.item.type; if (t === 'group' || t === 'display') return;
      var r = parseRaw(e.item, isObj(raw) && has(raw, e.item.linkId) ? raw[e.item.linkId] : undefined, utcOffset);
      if (r.answer) answers[e.item.linkId] = r.answer; else if (r.error) errs[e.item.linkId] = r.error;
    });
    return { answers: answers, errors: errs };
  }
  function visibility(q, raw, opts) {
    checkSubset(q);
    return enabledMap(q, answersFromRaw(q, raw, opts && opts.utcOffset).answers);
  }

  // ---- QuestionnaireResponse: build and validate --------------------------------------------------------------------
  function buildResponse(q, raw, opts) {
    checkSubset(q);
    opts = opts || {};
    if (!isStr(opts.authored) || !validDateTime(opts.authored)) throw new TypeError('authored must be an ISO dateTime with a time zone (the renderer never reads the clock)');
    var status = opts.status === undefined ? 'completed' : opts.status;
    if (RESPONSE_STATUSES.indexOf(status) < 0) throw new TypeError('bad status');
    if (opts.id !== undefined && !isStr(opts.id)) throw new TypeError('id must be a non-empty string');
    if (opts.subject !== undefined && !isStr(opts.subject)) throw new TypeError('subject must be a reference string such as "Patient/123"');
    var ix = indexOf(q), parsed = answersFromRaw(q, raw, opts.utcOffset), en = enabledMap(q, parsed.answers), errors = [];
    ix.list.forEach(function (e) {
      var it = e.item; if (!en[it.linkId] || it.type === 'group' || it.type === 'display') return;
      if (parsed.errors[it.linkId]) errors.push({ code: parsed.errors[it.linkId].code, linkId: it.linkId, path: it.linkId, message: parsed.errors[it.linkId].message });
      else if (it.required === true && !parsed.answers[it.linkId] && (status === 'completed' || status === 'amended')) errors.push({ code: 'required-missing', linkId: it.linkId, path: it.linkId, message: 'this answer is required' });
    });
    if (errors.length) return { ok: false, errors: errors, response: null };
    function build(items) {
      var out = [];
      items.forEach(function (it) {
        if (!en[it.linkId] || it.type === 'display') return;
        if (it.type === 'group') { var kids = build(it.item || []); if (kids.length) out.push({ linkId: it.linkId, text: it.text, item: kids }); return; }
        if (!parsed.answers[it.linkId]) return;
        var o = { linkId: it.linkId }; if (it.text) o.text = it.text; o.answer = [parsed.answers[it.linkId]]; out.push(o);
      });
      return out;
    }
    var qr = { resourceType: 'QuestionnaireResponse' };
    if (opts.id) qr.id = opts.id;
    qr.questionnaire = q.url + '|' + q.version; qr.status = status; if (opts.subject) qr.subject = { reference: opts.subject };
    qr.authored = opts.authored; qr.item = build(q.item);
    return { ok: true, errors: [], response: qr };
  }

  function validateResponse(q, qr) {
    checkSubset(q);
    var errors = [], err = function (code, path, message) { errors.push({ code: code, path: path, message: message }); };
    if (!isObj(qr)) { err('not-object', '$', 'a QuestionnaireResponse must be an object'); return { ok: false, errors: errors }; }
    if (qr.resourceType !== 'QuestionnaireResponse') err('bad-resource-type', '$.resourceType', 'resourceType must be "QuestionnaireResponse"');
    Object.keys(qr).forEach(function (k) { if (['resourceType', 'id', 'questionnaire', 'status', 'subject', 'authored', 'item'].indexOf(k) < 0) err('unknown-field', '$.' + k, 'unknown field "' + k + '"'); });
    if (has(qr, 'id') && !isStr(qr.id)) err('bad-id', '$.id', 'id must be a non-empty string');
    if (RESPONSE_STATUSES.indexOf(qr.status) < 0) err('bad-status', '$.status', 'status must be one of ' + RESPONSE_STATUSES.join(', '));
    if (qr.questionnaire !== q.url + '|' + q.version) err('wrong-questionnaire', '$.questionnaire', 'questionnaire must be "' + q.url + '|' + q.version + '"');
    if (!isStr(qr.authored) || !validDateTime(qr.authored)) err('bad-authored', '$.authored', 'authored must be a dateTime with a time zone');
    if (has(qr, 'subject') && !(isObj(qr.subject) && isStr(qr.subject.reference))) err('bad-subject', '$.subject', 'subject must be { reference }');
    if (!Array.isArray(qr.item)) { err('no-items', '$.item', 'item must be an array'); return { ok: errors.length === 0, errors: errors }; }
    var ix = indexOf(q), seen = {}, answers = {}, present = {};
    function walk(items, parentEntry, where) {
      items.forEach(function (r, i) {
        var at = where + '.item[' + i + ']';
        if (!isObj(r) || !isStr(r.linkId)) { err('bad-item', at, 'an item needs a linkId'); return; }
        Object.keys(r).forEach(function (k) { if (['linkId', 'text', 'answer', 'item'].indexOf(k) < 0) err('unknown-field', at + '.' + k, 'unknown field "' + k + '"'); });
        var e = has(ix.byId, r.linkId) ? ix.byId[r.linkId] : null;
        if (!e) { err('unknown-link-id', at, 'linkId "' + r.linkId + '" is not in the questionnaire'); return; }
        if (has(seen, r.linkId)) { err('duplicate-item', at, 'linkId "' + r.linkId + '" appears twice'); return; }
        seen[r.linkId] = true; present[r.linkId] = true;
        if (e.parent !== parentEntry) { err('wrong-nesting', at, 'linkId "' + r.linkId + '" is not at this place in the questionnaire'); return; }
        if (has(r, 'text') && r.text !== e.item.text) err('text-mismatch', at + '.text', 'text differs from the questionnaire');
        var it = e.item;
        if (it.type === 'display') { err('answer-on-display', at, 'display items are not part of a response'); return; }
        if (it.type === 'group') {
          if (has(r, 'answer')) err('answer-on-group', at + '.answer', 'a group has no answer');
          if (!Array.isArray(r.item)) err('no-items', at + '.item', 'a group item needs child items'); else walk(r.item, e, at + '.item'); return;
        }
        if (has(r, 'item')) err('item-on-question', at + '.item', 'only groups have child items');
        if (!Array.isArray(r.answer) || r.answer.length === 0) { err('no-answer', at + '.answer', 'an answered item needs one answer'); return; }
        if (r.answer.length > 1) err('multiple-answers', at + '.answer', 'only one answer per item is supported in v1');
        var a = r.answer[0], want = VALUE_KEY[it.type], keys = isObj(a) ? Object.keys(a) : [];
        if (!isObj(a) || keys.length !== 1 || keys[0] !== want) { err('wrong-answer-type', at + '.answer[0]', 'a ' + it.type + ' item takes exactly ' + want); return; }
        var v = a[want], ok = true;
        if (it.type === 'boolean') ok = typeof v === 'boolean';
        else if (it.type === 'decimal') ok = isFiniteNum(v);
        else if (it.type === 'integer') ok = Number.isSafeInteger(v);
        else if (it.type === 'date') ok = typeof v === 'string' && validDate(v);
        else if (it.type === 'dateTime') ok = typeof v === 'string' && validDateTime(v);
        else if (it.type === 'string' || it.type === 'text') ok = typeof v === 'string' && v.trim().length > 0;
        else if (it.type === 'quantity') {
          ok = isObj(v) && isFiniteNum(v.value);
          var u = unitOf(it);
          if (ok && u && ((has(v, 'code') && v.code !== u.code) || (has(v, 'system') && v.system !== u.system))) { err('unit-mismatch', at + '.answer[0].valueQuantity', 'the unit must be the one the questionnaire declares'); return; }
        }
        else if (it.type === 'choice') {
          ok = isObj(v) && it.answerOption.some(function (o) { return o.valueCoding.code === v.code && (o.valueCoding.system || '') === (v.system || ''); });
          if (!ok) { err('not-an-option', at + '.answer[0].valueCoding', 'the answer is not one of the listed options'); return; }
        }
        if (!ok) { err('bad-answer-value', at + '.answer[0].' + want, 'the value is not a valid ' + it.type); return; }
        answers[r.linkId] = a;
      });
    }
    walk(qr.item, null, '$.item');
    var en = enabledMap(q, answers), done = qr.status === 'completed' || qr.status === 'amended';
    ix.list.forEach(function (e) {
      var it = e.item;
      if (present[it.linkId] && !en[it.linkId]) err('disabled-item-answered', '$', 'item "' + it.linkId + '" is present but its enableWhen is not satisfied');
      if (done && en[it.linkId] && it.required === true && it.type !== 'group' && it.type !== 'display' && !has(answers, it.linkId)) err('required-missing', '$', 'required item "' + it.linkId + '" has no answer');
    });
    return { ok: errors.length === 0, errors: errors };
  }

  // ---- HTML ----------------------------------------------------------------------------------------------------------
  function renderHtml(q, opts) {
    checkSubset(q);
    opts = opts || {};
    var ix = indexOf(q), en = enabledMap(q, {}), out = [], init = initialOf(q, ix, opts);
    function control(e) {
      var it = e.item, id = 'vcf-' + e.n, iv = has(init.values, it.linkId) ? init.values[it.linkId] : '', va = iv === '' ? '' : ' value="' + esc(iv) + '"', a = ' id="' + id + '" name="' + id + '" data-control data-link-id="' + esc(it.linkId) + '" data-type="' + it.type + '"' + (it.required === true ? ' aria-required="true"' : '') + ' aria-describedby="' + id + '-err"';
      var u = unitOf(it), unit = u ? '<span class="vcf-unit">' + esc(u.display || u.code || '') + '</span>' : '';
      var sel = function (v) { return iv === v ? ' selected' : ''; };
      switch (it.type) {
        case 'boolean': return '<select' + a + '><option value="">Select</option><option value="true"' + sel('true') + '>Yes</option><option value="false"' + sel('false') + '>No</option></select>';
        case 'decimal': return '<input type="number" step="any" inputmode="decimal"' + a + va + '>' + unit;
        case 'quantity': return '<input type="number" step="any" inputmode="decimal"' + a + va + '>' + unit;
        case 'integer': return '<input type="number" step="1" inputmode="numeric"' + a + va + '>' + unit;
        case 'date': return '<input type="date"' + a + va + '>';
        case 'dateTime': return '<input type="datetime-local"' + a + va + '>';
        case 'text': return '<textarea rows="3"' + a + '>' + esc(iv) + '</textarea>';
        case 'choice': return '<select' + a + '><option value="">Select</option>' + it.answerOption.map(function (o) { var c = o.valueCoding, v = (c.system || '') + '|' + c.code; return '<option value="' + esc(v) + '"' + sel(v) + '>' + esc(c.display || c.code) + '</option>'; }).join('') + '</select>';
        default: return '<input type="text"' + a + va + '>' + unit;
      }
    }
    function node(e) {
      var it = e.item, hid = en[it.linkId] ? '' : ' hidden', id = esc(it.linkId);
      if (it.type === 'group') return '<fieldset class="vcf-item vcf-group" data-link-id="' + id + '"' + hid + '><legend>' + esc(it.text || '') + '</legend>' + ix.list.filter(function (c) { return c.parent === e; }).map(node).join('') + '</fieldset>';
      if (it.type === 'display') return '<p class="vcf-item vcf-display" data-link-id="' + id + '"' + hid + '>' + esc(it.text || '') + '</p>';
      return '<div class="vcf-item vcf-type-' + it.type + '" data-link-id="' + id + '"' + hid + '><label for="vcf-' + e.n + '">' + esc(it.text || it.linkId) + (it.required === true ? '<span class="vcf-req" aria-hidden="true"> *</span>' : '') + '</label>' + (has(init.notes, it.linkId) && init.notes[it.linkId] !== '' ? '<div class="vcf-note" id="vcf-' + e.n + '-note">' + esc(init.notes[it.linkId]) + '</div>' : '') + control(e) + '<div class="vcf-error" id="vcf-' + e.n + '-err" data-error-for="' + id + '" role="alert" hidden></div></div>';
    }
    out.push('<form class="vcf-form" novalidate data-form-url="' + esc(q.url) + '" data-form-version="' + esc(q.version) + '">');
    if (opts.banner !== false) out.push('<p class="vcf-banner">' + esc(BANNER) + '</p>');
    out.push('<h2 class="vcf-title">' + esc(q.title || q.name || q.url) + '</h2>');
    if (q.status === 'draft') out.push('<p class="vcf-status">Draft form (synthetic)</p>');
    ix.list.filter(function (e) { return !e.parent; }).forEach(function (e) { out.push(node(e)); });
    out.push('<div class="vcf-summary" role="alert" hidden></div><button type="submit" class="vcf-submit">Submit</button></form>');
    return out.join('\n');
  }

  // ---- browser wiring (the only code that touches the DOM; local only: nothing is sent anywhere) --------------------------
  function localOffset(d) { var m = -d.getTimezoneOffset(), s = m < 0 ? '-' : '+', a = Math.abs(m); return s + ('0' + Math.floor(a / 60)).slice(-2) + ':' + ('0' + (a % 60)).slice(-2); }
  function mount(rootEl, q, opts) {
    opts = opts || {};
    rootEl.innerHTML = renderHtml(q, opts);
    var doc = rootEl.ownerDocument, form = rootEl.querySelector('form'), result = doc.createElement('div'); result.className = 'vcf-result'; rootEl.appendChild(result);
    var now = function () { return opts.now ? opts.now() : new Date(); };
    function raw() { var r = {}; Array.prototype.forEach.call(form.querySelectorAll('[data-control]'), function (el) { r[el.getAttribute('data-link-id')] = el.value; }); return r; }
    function update() {
      var vis = visibility(q, raw(), { utcOffset: localOffset(now()) });
      Array.prototype.forEach.call(form.querySelectorAll('.vcf-item'), function (el) { var on = vis[el.getAttribute('data-link-id')] === true; el.hidden = !on; Array.prototype.forEach.call(el.querySelectorAll('[data-control]'), function (c) { c.disabled = !on; }); });
    }
    form.addEventListener('input', update); form.addEventListener('change', update);
    form.addEventListener('submit', function (ev) {
      ev.preventDefault(); update();
      Array.prototype.forEach.call(form.querySelectorAll('.vcf-error'), function (el) { el.hidden = true; el.textContent = ''; });
      var summary = form.querySelector('.vcf-summary'); summary.hidden = true; summary.textContent = ''; result.textContent = '';
      var d = now(), built = buildResponse(q, raw(), { authored: d.toISOString(), utcOffset: localOffset(d), subject: opts.subject, id: opts.id });
      if (!built.ok) {
        built.errors.forEach(function (e) { var el = form.querySelector('[data-error-for="' + (window.CSS && CSS.escape ? CSS.escape(e.linkId) : e.linkId.replace(/"/g, '\\"')) + '"]'); if (el) { el.textContent = e.message; el.hidden = false; } });
        summary.textContent = built.errors.length === 1 ? 'Please fix 1 answer.' : 'Please fix ' + built.errors.length + ' answers.'; summary.hidden = false; return;
      }
      var json = JSON.stringify(built.response, null, 2), pre = doc.createElement('pre'); pre.className = 'vcf-json'; pre.textContent = json;
      var a = doc.createElement('a'); a.className = 'vcf-download'; a.textContent = 'Download response (local file)';
      a.download = 'questionnaire-response-' + String(q.name || 'form').replace(/[^A-Za-z0-9._-]/g, '-') + '.json';
      a.href = 'data:application/json;charset=utf-8,' + encodeURIComponent(json);
      result.appendChild(doc.createElement('h3')).textContent = 'QuestionnaireResponse (not sent anywhere)'; result.appendChild(a); result.appendChild(pre);
      if (opts.onResponse) opts.onResponse(built.response);
    });
    update();
    return { form: form, update: update, raw: raw };
  }

  return { RendererError: RendererError, BANNER: BANNER, TYPES: TYPES, checkSubset: checkSubset, renderHtml: renderHtml, mount: mount, visibility: visibility, buildResponse: buildResponse, validateResponse: validateResponse };
});

/* VCF fill page (T-072d, decision F-037): plain browser JS, no libraries, no inline code.
 *
 * One file, two homes: loaded as a plain <script> in the browser (global `VCFFill`) and required by Node tests.
 * Planned shape (F-037): a pure core (no DOM, no network, no clock) plus a thin wiring part that takes `doc` and `fetch`
 * as arguments, so Node can test it with a real server and a tiny fake `doc`. Tests live in src/ui/ui-check.js, not here.
 *
 *   start(doc)   no-op in T-072d1; the wiring arrives in T-072d4 and d5
 *
 * Rules that bind this file: no eval, no inline script, no storage or cookies, only relative "/..." fetches,
 * every string from the server escaped or set with textContent.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VCFFill = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  function start(doc) { void doc; }
  return { start: start };
});

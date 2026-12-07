#!/usr/bin/env node
'use strict';
// Static guard for the Fill page (T-072d1, F-037) and the tests of its later pieces (d2 to d5 add sections here).
//   node src/ui/ui-check.js --selftest
// Rules for ui/fill.html and ui/fill.js (the page is served with script-src 'self', F-036; these rules keep it that way):
//   no eval(, no new Function, no document.write, no string setTimeout/setInterval, no inline <script>, no on...= attributes,
//   no http:// or https://, no localStorage / sessionStorage / document.cookie, no XMLHttpRequest / WebSocket / import(,
//   every fetch( takes a literal path starting "/", script src values only /ui/renderer.js and /ui/fill.js, banner present.
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const BANNER = 'Prototype. Synthetic data only. Not for clinical use.';
const ALLOWED_SRC = ['/ui/renderer.js', '/ui/fill.js'];

const RULES = [   // [code, applies to, pattern that must NOT match]
  ['eval',            'both', /\beval\s*\(/],
  ['new-function',    'both', /\bnew\s+Function\b/],
  ['document-write',  'both', /\bdocument\s*\.\s*write(ln)?\s*\(/],
  ['string-timer',    'both', /\bset(Timeout|Interval)\s*\(\s*['"`]/],
  ['http-url',        'both', /https?:\/\//i],
  ['local-storage',   'both', /\blocalStorage\b/],
  ['session-storage', 'both', /\bsessionStorage\b/],
  ['cookie',          'both', /\bdocument\s*\.\s*cookie\b/],
  ['xhr',             'both', /\bXMLHttpRequest\b/],
  ['websocket',       'both', /\bWebSocket\b/],
  ['dynamic-import',  'both', /\bimport\s*\(/],
  ['on-attribute',    'html', /<[a-z][^>]*\son[a-z]+\s*=/i],
  ['inline-script',   'html', /<script(?![^>]*\ssrc\s*=)[^>]*>/i],
];

function checkFile(kind, text) {   // -> sorted list of violated rule codes (empty = clean)
  const bad = new Set();
  for (const [code, applies, re] of RULES) if ((applies === 'both' || applies === kind) && re.test(text)) bad.add(code);
  const fetchRe = /\bfetch\s*\(/g; let m;
  while ((m = fetchRe.exec(text))) if (!/^\s*(['"`])\/(?!\/)/.test(text.slice(m.index + m[0].length))) bad.add('fetch-path');
  if (kind === 'html') {
    if (!text.includes(BANNER)) bad.add('banner-missing');
    const srcRe = /<script\b[^>]*\ssrc\s*=\s*(["'])(.*?)\1/gi;
    while ((m = srcRe.exec(text))) if (!ALLOWED_SRC.includes(m[2])) bad.add('script-src');
    if (/<script\b[^>]*\ssrc\s*=\s*[^"'\s>]/i.test(text)) bad.add('script-src');   // unquoted src
  }
  return [...bad].sort();
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

async function selftest() {
  const html = fs.readFileSync(path.join(ROOT, 'ui', 'fill.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'ui', 'fill.js'), 'utf8');

  // 1. the real files are clean
  assert.deepStrictEqual(checkFile('html', html), [], 'ui/fill.html breaks a rule');
  assert.deepStrictEqual(checkFile('js', js), [], 'ui/fill.js breaks a rule');

  // 2. required shape of the page
  assert.ok(html.includes(BANNER), 'banner present');
  assert.ok(/<input[^>]*type="file"[^>]*accept="\.json,application\/json,application\/fhir\+json"/.test(html), 'file input with the agreed accept list');
  for (const id of ['vcf-status', 'vcf-suggestions', 'vcf-form', 'vcf-response']) assert.ok(new RegExp(`id="${id}"`).test(html), `container ${id}`);
  assert.ok(/id="vcf-status"[^>]*aria-live="polite"/.test(html) || /aria-live="polite"[^>]*id="vcf-status"/.test(html), 'vcf-status is a live region');
  const srcs = [...html.matchAll(/<script\b[^>]*\ssrc="([^"]*)"/g)].map(x => x[1]);
  assert.deepStrictEqual(srcs, ALLOWED_SRC, 'exactly the two scripts, in order');
  assert.strictEqual((html.match(/<script\b/g) || []).length, 2, 'exactly two script tags');
  assert.strictEqual(path.basename(srcs[0]), 'renderer.js');
  const fill = require('../../ui/fill.js');
  assert.deepStrictEqual(Object.keys(fill), ['start'], 'VCFFill exports only start for now');
  assert.strictEqual(fill.start({}), undefined, 'start is a no-op');
  const syn = spawnSync(process.execPath, ['--check', path.join(ROOT, 'ui', 'fill.js')], { encoding: 'utf8' });
  assert.strictEqual(syn.status, 0, 'node --check ui/fill.js: ' + syn.stderr);

  // 3. deliberate violations: each must be caught by its own rule (and the clean file by none)
  const cases = [
    ['eval',            'js',   js + '\neval("1");'],
    ['new-function',    'js',   js + '\nnew Function("return 1");'],
    ['document-write',  'js',   js + '\ndocument.write("x");'],
    ['string-timer',    'js',   js + '\nsetTimeout("go()", 5);'],
    ['string-timer',    'js',   js + '\nsetInterval(`go()`, 5);'],
    ['http-url',        'js',   js + '\nvar u = "https://example.org/x";'],
    ['http-url',        'html', html.replace('</main>', '<img src="http://example.org/a.png"></main>')],
    ['local-storage',   'js',   js + '\nvar s = localStorage;'],
    ['session-storage', 'js',   js + '\nvar s = sessionStorage;'],
    ['cookie',          'js',   js + '\nvar c = document.cookie;'],
    ['xhr',             'js',   js + '\nnew XMLHttpRequest();'],
    ['websocket',       'js',   js + '\nnew WebSocket("/x");'],
    ['dynamic-import',  'js',   js + '\nimport("/ui/x.js");'],
    ['fetch-path',      'js',   js + '\nfetch(url);'],
    ['fetch-path',      'js',   js + '\nfetch("//other/x");'],
    ['fetch-path',      'js',   js + '\nfetch("x/y");'],
    ['on-attribute',    'html', html.replace('<h1>', '<h1 onclick="x()">')],
    ['on-attribute',    'html', html.replace('<h1>', "<h1 onmouseover='x()'>")],
    ['inline-script',   'html', html.replace('</main>', '<script>var a=1;</script></main>')],
    ['banner-missing',  'html', html.replace(BANNER, 'Hello.')],
    ['script-src',      'html', html.replace('/ui/fill.js', '/ui/other.js')],
    ['script-src',      'html', html.replace('/ui/renderer.js', '/ui/preview.html')],
    ['script-src',      'html', html.replace('src="/ui/fill.js"', 'src=/ui/other.js')],
  ];
  for (const [code, kind, text] of cases) assert.ok(checkFile(kind, text).includes(code), `rule ${code} did not catch its violation`);
  assert.ok(cases.length >= 8);
  const codes = new Set(cases.map(c => c[0]));
  for (const [code] of RULES) assert.ok(codes.has(code), `rule ${code} has no deliberate violation`);
  for (const code of ['fetch-path', 'banner-missing', 'script-src']) assert.ok(codes.has(code));
  // allowed forms stay allowed
  assert.deepStrictEqual(checkFile('js', js + '\nfetch("/suggest", { method: "POST" });\nfetch(\'/prefill?formId=x\');'), [], 'literal relative fetch is fine');

  // 4. smoke test: the real server serves the two files with the F-036 CSP; preview.html stays unserved
  const { createServer, UI_CSP } = require('../server/app.js');
  const server = createServer({});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    for (const [name, type] of [['fill.html', 'text/html'], ['fill.js', 'text/javascript'], ['renderer.js', 'text/javascript']]) {
      const r = await get(port, '/ui/' + name);
      assert.strictEqual(r.status, 200, `GET /ui/${name}`);
      assert.ok(r.headers['content-type'].startsWith(type), `type of ${name}`);
      assert.strictEqual(r.headers['content-security-policy'], UI_CSP, `CSP on ${name}`);
      assert.strictEqual(r.body, fs.readFileSync(path.join(ROOT, 'ui', name), 'utf8'), `${name} served byte for byte`);
    }
    assert.strictEqual((await get(port, '/ui/preview.html')).status, 404, 'preview.html is still not served');
  } finally { await new Promise(r => server.close(r)); }

  console.log('ui-check selftest OK');
}

module.exports = { checkFile, RULES, BANNER, ALLOWED_SRC };

if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });
  else console.log('usage: node src/ui/ui-check.js --selftest');
}

'use strict';
// VCF shared look checks (S5.05a, EMR-1). Prototype. Synthetic data only. Not for clinical use.
// Checks ui/vcf-ui.css (the Case analytics app's tokens plus VCF layout) and that the restyled pages link it:
//   - the vendored token block is byte for byte the pinned one (sha256 below; same block as the EMR repo's vendor/ui-tokens.css);
//   - light and dark both define every token the layout uses, and nothing under the block defines a colour of its own;
//   - the sheet loads nothing (no @import, url(, http, font-face) and sets no fixed width wider than a phone;
//   - text on the page and card backgrounds keeps WCAG AA contrast (4.5) in light and dark;
//   - every page listed in RESTYLED links /ui/vcf-ui.css and has no inline <style>;
//   - ui/preview.html (generated, opens from disk, no network so it cannot link the sheet) carries the sheet unchanged in its one <style>.
// Real-browser checks at 1280px and 390px, light and dark, are in docs/UI-CHECK.md (a screen cannot be checked in Node).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const BLOCK_SHA256 = '11330c1f612bd6a99facc5184220fe2b6e874c5fa06c3fcb58fce1bc91a218b5';
const BEGIN = '/* ---- BEGIN VERBATIM ---- */\n', END = '/* ---- END VERBATIM ---- */';
const RESTYLED = ['fill.html', 'builder.html', 'mapper.html', 'llm.html'];   // add a page here when its S5.05 row is done

const sha = t => crypto.createHash('sha256').update(t).digest('hex');
function parts(css) {   // -> { block, rest }
  const a = css.indexOf(BEGIN), b = css.indexOf(END);
  if (a < 0 || b < a) throw new Error('the BEGIN and END marker lines are missing or out of order');
  return { block: css.slice(a + BEGIN.length, b), rest: css.slice(0, a) + css.slice(b + END.length) };
}
function tokens(block) {   // -> { light: {name: value}, dark: {name: value} }
  const lines = block.split('\n').filter(l => l.trim());
  const decl = t => { const o = {}; for (const m of t.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) o[m[1]] = m[2].trim(); return o; };
  const dark = lines.find(l => /prefers-color-scheme:\s*dark/.test(l)), light = lines.find(l => /^:root\s*\{/.test(l));
  if (!dark || !light) throw new Error('light or dark token line missing');
  return { light: decl(light), dark: decl(dark.slice(dark.indexOf('{ :root')) ) };
}
const lum = hex => { if (/^#[0-9a-f]{3}$/i.test(hex)) hex = '#' + hex.slice(1).replace(/./g, '$&$&'); const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

function check(css, pages) {   // -> list of problem codes (empty = clean)
  const bad = [];
  let p;
  try { p = parts(css); } catch (e) { return ['markers']; }
  if (sha(p.block) !== BLOCK_SHA256) bad.push('block-changed');
  let t;
  try { t = tokens(p.block); } catch (e) { return bad.concat('tokens'); }
  const light = t.light, dark = Object.assign({}, light, t.dark);   // the dark block only overrides
  const used = new Set([...p.rest.matchAll(/var\(--([a-z0-9-]+)\)/g)].map(m => m[1]));
  for (const n of used) if (!(n in light)) { bad.push('undefined-token:' + n); }
  if (/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(p.rest.replace(/\/\*[\s\S]*?\*\//g, ''))) bad.push('own-colour');
  if (/@import|url\(|https?:|@font-face/i.test(css.replace(/\/\*[\s\S]*?\*\//g, ''))) bad.push('loads-something');
  if (/(?:^|[;{\s])(?:min-)?width\s*:\s*(?:[4-9]\d\d|\d{4,})px/.test(p.rest)) bad.push('wide-fixed-width');
  const low = (a, b) => { const r = ratio(a, b); return !(r >= 4.5); };   // NaN (a colour that cannot be read) counts as too low
  for (const [mode, v] of [['light', light], ['dark', dark]]) {
    for (const bg of ['bg', 'panel']) for (const fg of ['text', 'muted', 'accent', 'bad']) if (low(v[fg], v[bg])) bad.push(`contrast:${mode}:${fg}-on-${bg}`);
    if (low(v.text, v['warn-bg'])) bad.push(`contrast:${mode}:text-on-warn-bg`);   // the banner and DEMO pill use text on warn-bg (warn on warn-bg is 4.43 in light mode)
    if (low(v['on-accent'], v.accent)) bad.push(`contrast:${mode}:on-accent`);
  }
  if (/\.vcf-(banner|demo)\s*\{[^}]*[^-]color:var\(--warn\)/.test(p.rest)) bad.push('banner-warn-text');
  for (const [name, html] of Object.entries(pages || {})) {
    if (!/<link rel="stylesheet" href="\/ui\/vcf-ui\.css">/.test(html)) bad.push('not-linked:' + name);
    if (/<style[\s>]/i.test(html)) bad.push('inline-style:' + name);
  }
  return bad.sort();
}

function checkPreview(css, html) {   // -> problem codes for the generated preview page
  const blocks = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(m => m[1]), bad = [];
  if (blocks.length !== 1) bad.push('style-count');
  if (!blocks.length || !blocks[0].includes(css.trim())) bad.push('sheet-not-embedded');
  return bad;
}

function selftest() {
  const css = fs.readFileSync(path.join(ROOT, 'ui', 'vcf-ui.css'), 'utf8');
  const pages = {}; for (const n of RESTYLED) pages[n] = fs.readFileSync(path.join(ROOT, 'ui', n), 'utf8');
  assert.deepStrictEqual(check(css, pages), [], 'ui/vcf-ui.css or a restyled page breaks a rule');
  const prev = fs.readFileSync(path.join(ROOT, 'ui', 'preview.html'), 'utf8');
  assert.deepStrictEqual(checkPreview(css, prev), [], 'ui/preview.html does not carry ui/vcf-ui.css (fix: node scripts/build-preview.js --write)');
  assert.deepStrictEqual(checkPreview(css, prev.replace('--accent:#0d6b50', '--accent:#0d6b51')), ['sheet-not-embedded'], 'an out-of-date copy of the sheet is caught');
  assert.ok(checkPreview(css, prev.replace('<style>', '<style>\n').replace('</style>', '</style><style>a{}</style>')).includes('style-count'), 'a second style block is caught');
  // planted faults: each must be caught
  const fault = (name, mutate, code) => { const r = check(mutate(css), pages); assert.ok(r.some(x => x.startsWith(code)), `${name}: expected ${code}, got ${JSON.stringify(r)}`); };
  fault('accent changed', s => s.replace('--accent:#0d6b50', '--accent:#0d6b51'), 'block-changed');
  fault('markers removed', s => s.replace(BEGIN, ''), 'markers');
  fault('unknown token used', s => s + '\n.x { color:var(--nope); }', 'undefined-token');
  fault('own colour', s => s + '\n.x { color:#123456; }', 'own-colour');
  fault('remote import', s => s + '\n@import url(x.css);', 'loads-something');
  fault('fixed width', s => s + '\n.x { width:480px; }', 'wide-fixed-width');
  const r1 = check(css, { 'fill.html': '<style>a{}</style>' }); assert.ok(r1.includes('inline-style:fill.html') && r1.includes('not-linked:fill.html'), 'a page with its own style and no link is caught');
  assert.ok(ratio('#fff', '#000') > 20 && ratio('#fff', '#fff') === 1, 'three-digit colours are read');
  assert.ok(ratio('#9a6700', '#fff4d1') < 4.5, 'the vendored warn pair is below AA in light mode, so no text may use it');
  assert.ok(check(css.replace('.vcf-banner { background:var(--warn-bg); color:var(--text);', '.vcf-banner { background:var(--warn-bg); color:var(--warn);'), pages).includes('banner-warn-text'), 'warn text on warn-bg is caught');
  console.log('ui-style selftest ok');
}

module.exports = { check, checkPreview, parts, tokens, ratio, BLOCK_SHA256 };
if (require.main === module) { if (process.argv.includes('--selftest')) selftest(); else console.log('Usage: node src/ui/ui-style.js --selftest'); }

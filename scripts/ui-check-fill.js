#!/usr/bin/env node
/* VCF: Fill page browser check (T-072e, optional).
 * Prototype. Synthetic data only. Not for clinical use.
 *
 * Automates steps 1-7 and 9-12 of docs/UI-CHECK.md "Fill page" in a REAL browser.
 * NOT part of `npm test` (needs Playwright and a browser; the repo has no dependencies).
 *
 *   npm i --no-save playwright && npx playwright install chromium     (once, outside the repo's package.json)
 *   node scripts/ui-check-fill.js [--headed] [--browser chromium|firefox|webkit]
 *
 * It starts `node src/server/app.js --demo --port 0` itself, drives the page, prints one line per step
 * and a result row you can paste into docs/UI-CHECK.md. Exit code 0 only if every step passed.
 * Step 8 (HbA1c prefill through the page) stays open until a DM2 relationship exists (T-082).
 * It reads fixtures and starts a server; it writes nothing into the repo.
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const headed = args.includes('--headed');
const bi = args.indexOf('--browser');
const browserName = bi >= 0 ? args[bi + 1] : 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(browserName)) { console.error('--browser must be chromium, firefox or webkit'); process.exit(2); }

let pw;
try { pw = require('playwright'); } catch (e) {
  console.error('Playwright is not installed. Run: npm i --no-save playwright && npx playwright install chromium');
  process.exit(2);
}

const results = [];
function record(n, name, ok, note) {
  results.push({ n, name, ok, note: note || '' });
  console.log(`${ok ? 'PASS' : 'FAIL'}  step ${n}  ${name}${note ? '  -- ' + note : ''}`);
}
async function step(n, name, fn) {
  try { const note = await fn(); record(n, name, true, typeof note === 'string' ? note : ''); }
  catch (e) { record(n, name, false, String(e && e.message || e).split('\n')[0]); }
}
function expect(cond, msg) { if (!cond) throw new Error(msg); }

// The repo ships with the demo relations switched off (S5.09), so the server reads a throwaway copy of the slice with them on.
function activatedSlices() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-slices-'));
  fs.copyFileSync(path.join(ROOT, 'fixtures', 'slices', 'fever-dm2.slice.json'), path.join(dir, 'fever-dm2.slice.json'));
  fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ format: 'vcf/installed-slices/1', slices: ['when.fever-dm2.slice'],
    activated: ['fever-signals-body-temperature', 'type-2-diabetes-signals-hba1c'] }));
  return dir;
}

function startServer() {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'src/server/app.js'), '--demo', '--slices', activatedSlices(), '--port', '0'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const t = setTimeout(() => { p.kill(); reject(new Error('server did not start in 10 s')); }, 10000);
    p.stdout.on('data', d => {
      buf += d;
      const m = /VCF API on (http:\/\/[^\s]+)/.exec(buf);
      if (m) { clearTimeout(t); resolve({ proc: p, url: m[1] }); }
    });
    p.on('exit', c => { clearTimeout(t); reject(new Error('server exited early (' + c + ')\n' + buf)); });
  });
}

const { current } = require('./fixture-dates.js');
const dated = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-dated-'));
const fx = f => {   // the fever samples are picked as copies with current dates
  const file = path.join(ROOT, 'fixtures', f);
  if (!f.startsWith('bundles/fever')) return file;
  const copy = path.join(dated, path.basename(f));
  fs.writeFileSync(copy, current(fs.readFileSync(file, 'utf8')));
  return copy;
};
const text = (page, sel) => page.locator(sel).innerText();

(async () => {
  const { proc, url } = await startServer();
  console.log(`server ${url} (demo ON), browser ${browserName}${headed ? ' (headed)' : ''}`);
  const browser = await pw[browserName].launch({ headless: !headed });
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const requests = [];
  const consoleErrors = [];
  page.on('request', r => requests.push({ url: r.url(), method: r.method() }));
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push(String(e)));
  const status = () => text(page, '#vcf-status');
  const pick = async file => { await page.setInputFiles('#vcf-file', file); };
  const mark = () => requests.length;
  const since = i => requests.slice(i);

  try {
    await step(1, 'page loads with banner and file picker', async () => {
      await page.goto(url + '/ui/fill.html');
      expect((await text(page, '.vcf-banner')).includes('Prototype. Synthetic data only. Not for clinical use.'), 'banner missing');
      expect(await page.locator('#vcf-file').count() === 1, 'file picker missing');
      expect(await page.locator('input, button, select, textarea').count() === 1, 'unexpected extra controls');
    });

    await step(2, 'fever-no-temperature: DEMO-labelled card', async () => {
      await pick(fx('bundles/fever-no-temperature.json'));
      await page.waitForSelector('#vcf-suggestions .vcf-card');
      expect(await status() === 'Done.', 'status is "' + await status() + '"');
      const card = page.locator('#vcf-suggestions .vcf-card');
      expect(await card.count() === 1, 'expected 1 card');
      const t = await card.innerText();
      expect(t.trimStart().startsWith('DEMO'), 'DEMO label is not first');
      expect(t.includes('body-temperature'), 'form id missing');
      expect(await page.locator('.vcf-open').count() === 1, 'Open form button missing');
    });

    await step(3, 'Open form: empty form, released line in demo mode', async () => {
      await page.click('.vcf-open');
      await page.waitForSelector('#vcf-form form.vcf-form');
      expect(await status() === 'Form ready. Nothing was prefilled.', 'status is "' + await status() + '"');
      expect((await text(page, '#vcf-form')).includes('status released (demo mode)'), '"status released (demo mode)" line missing');
      const v = await page.locator('#vcf-form input[data-control]').first().inputValue();
      expect(v === '', 'temperature field is not empty');
    });

    await step(4, 'enter 38.5, submit: QuestionnaireResponse', async () => {
      await page.locator('#vcf-form input[data-control]').first().fill('38.5');
      await page.click('#vcf-form .vcf-submit');
      await page.waitForSelector('#vcf-form .vcf-json, #vcf-response .vcf-json');
      const json = JSON.parse(await text(page, '.vcf-json'));
      expect(json.resourceType === 'QuestionnaireResponse', 'not a QuestionnaireResponse');
      expect(json.questionnaire === 'urn:vcf:questionnaire:body-temperature|1', 'canonical is ' + json.questionnaire);
      expect(JSON.stringify(json).includes('"valueDecimal": 38.5') || JSON.stringify(json).includes('"valueDecimal":38.5'), 'valueDecimal 38.5 missing');
      expect(await status() === 'Response ready. Saved nowhere: use the download link.', 'status is "' + await status() + '"');
      expect(await page.locator('a.vcf-download').count() === 1, 'download link missing');
    });

    await step(5, 'download link saves the same response (data: link under CSP)', async () => {
      const shown = JSON.parse(await text(page, '.vcf-json'));
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('a.vcf-download')]);
      const p = await dl.path();
      const saved = JSON.parse(fs.readFileSync(p, 'utf8'));
      expect(JSON.stringify(saved) === JSON.stringify(shown), 'downloaded file differs from the shown response');
      expect(/\.json$/.test(dl.suggestedFilename()), 'file name is ' + dl.suggestedFilename());
    });

    await step(6, 'fever-recent-temperature: old card/form/response gone, "Not suggested, and why"', async () => {
      await pick(fx('bundles/fever-recent-temperature.json'));
      await page.waitForFunction(() => document.getElementById('vcf-status').textContent === 'Done.');
      expect(await page.locator('#vcf-suggestions .vcf-card').count() === 0, 'a card is still shown');
      expect((await text(page, '#vcf-form')).trim() === '', 'old form still shown');
      expect((await text(page, '#vcf-response')).trim() === '', 'old response still shown');
      const t = await text(page, '#vcf-suggestions');
      expect(t.includes('Not suggested, and why') && t.includes('body-temperature'), 'suppressed section missing');
    });

    await step(7, 'empty bundle: "No form suggested for this file."', async () => {
      await pick(fx('bundles/empty.json'));
      await page.waitForFunction(() => document.getElementById('vcf-status').textContent === 'Done.');
      expect((await text(page, '#vcf-suggestions')).includes('No form suggested for this file.'), 'message missing');
    });

    record(8, 'HbA1c prefill through the page', true, 'SKIPPED by design until a DM2 relationship exists (T-082); covered in code by src/ui/ui-check.js section 8');

    await step(9, 'non-Bundle JSON: message, no request made', async () => {
      const i = mark();
      await page.setInputFiles('#vcf-file', { name: 'package.json', mimeType: 'application/json', buffer: fs.readFileSync(path.join(ROOT, 'package.json')) });
      await page.waitForFunction(() => /bundle|fhir/i.test(document.getElementById('vcf-status').textContent));
      const api = since(i).filter(r => /\/(suggest|prefill|forms)/.test(new URL(r.url).pathname));
      expect(api.length === 0, 'a request was sent: ' + api.map(r => r.method + ' ' + r.url).join(', '));
      return 'status: ' + (await status());
    });

    await step(11, 'only same-origin /ui, /suggest, /prefill, /extract, /forms requests (steps 2-9)', async () => {
      const origin = new URL(url).origin;
      const bad = requests.filter(r => {
        if (r.url.startsWith('data:')) return false;
        const u = new URL(r.url);
        if (u.origin !== origin) return true;
        return !/^\/(ui\/|suggest$|prefill$|extract$|forms\/)/.test(u.pathname) && u.pathname !== '/favicon.ico';
      });
      expect(bad.length === 0, 'unexpected: ' + bad.map(r => r.method + ' ' + r.url).join(', '));
      expect(consoleErrors.filter(e => !/favicon/i.test(e)).length === 0, 'console errors: ' + consoleErrors.join(' | '));
    });

    await step(12, 'narrow window (390 px): no sideways scrolling', async () => {
      await pick(fx('bundles/fever-no-temperature.json'));
      await page.waitForSelector('#vcf-suggestions .vcf-card');
      await page.click('.vcf-open');
      await page.waitForSelector('#vcf-form form.vcf-form');
      await page.locator('#vcf-form input[data-control]').first().fill('38.5');
      await page.click('#vcf-form .vcf-submit');
      await page.waitForSelector('.vcf-json');
      await page.setViewportSize({ width: 390, height: 800 });
      const w = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      expect(w.sw <= w.cw, `page is ${w.sw}px wide in a ${w.cw}px window`);
    });

    await step(10, 'server stopped: "Cannot reach the VCF server."', async () => {
      proc.kill();
      await new Promise(r => proc.once('exit', r));
      await pick(fx('bundles/empty.json'));   // not the file step 12 left selected, so the picker fires
      await page.waitForFunction(() => /Cannot reach the VCF server/.test(document.getElementById('vcf-status').textContent), null, { timeout: 10000 });
    });
  } finally {
    await browser.close();
    try { proc.kill(); } catch (e) { /* already stopped */ }
  }

  results.sort((a, b) => a.n - b.n);
  const failed = results.filter(r => !r.ok);
  const passedList = results.filter(r => r.ok && r.n !== 8).map(r => r.n).join(', ');
  const ver = (() => { try { return pw[browserName].name() + ' (Playwright ' + require('playwright/package.json').version + ')'; } catch (e) { return browserName; } })();
  console.log('\n' + (failed.length ? failed.length + ' step(s) FAILED' : 'All automated steps passed.'));
  console.log('Row for docs/UI-CHECK.md (edit "By"; add your own look at the screen and the real mobile layout):');
  console.log(`| ${new Date().toISOString().slice(0, 10)} | ${ver} | ${os.userInfo().username} (scripted) | ${passedList}${failed.length ? ' (failed: ' + failed.map(r => r.n).join(', ') + ')' : ''}; 8 skipped | scripts/ui-check-fill.js; step 1-12 automated, not a human look |`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });

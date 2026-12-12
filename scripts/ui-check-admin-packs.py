# VCF admin screen, disease packs section: real-browser check at 1200px and 375px (S12.08d). Prototype. Synthetic data only.
# Needs Python Playwright (pip install playwright; playwright install chromium). Not part of npm test. Usage: python3 scripts/ui-check-admin-packs.py [out-dir]
# Per width, starts `node src/server/app.js --allow-admin --slices <scratch> --market <scratch> --installed <scratch> --port 0` (demo OFF) with a scratch Marketplace that
# offers one relation set and one draft pack naming it (plus a Cohort module part VCF cannot install). Checks: no pack yet; install the pack from the Marketplace list;
# the pack shows name, draft review state and the skipped part; Activate switches its relation on and, with demo OFF, says it is hidden; demo ON makes it speak;
# Deactivate switches it off again; unsaved relation ticks block the switch; no sideways scroll, no page error, no failed or outside request.
import subprocess, re, sys, json, os, tempfile, shutil, hashlib
from playwright.sync_api import sync_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix='vcf-packs-shots-')
os.makedirs(OUT, exist_ok=True)
sha = lambda t: 'sha256:' + hashlib.sha256(t.encode()).hexdigest()
ok = True
def check(name, cond):
    global ok
    print(('PASS ' if cond else 'FAIL ') + name)
    ok = ok and bool(cond)

def scratch():
    sc = tempfile.mkdtemp(prefix='vcf-packs-')
    M = sc + '/market'
    def put(f, t):
        os.makedirs(os.path.dirname(f'{M}/{f}'), exist_ok=True); open(f'{M}/{f}', 'w').write(t)
    el = lambda i, c: json.dumps({'format': 'vibe-encyclopedia-element/1', 'id': i, 'version': '0.1.0', 'name': i, 'anchor': {'codes': [{'system': 'http://loinc.org', 'code': c, 'version': 'demo-1'}]}})
    rs = json.dumps({'format': 'vibe-encyclopedia-relation-set/1', 'id': 'a.set', 'version': '0.1.0', 'status': 'draft', 'relations': [{'id': 'a-signals-b', 'relationType': 'signals',
        'from': {'kind': 'element', 'id': 'a.el'}, 'to': {'kind': 'element', 'id': 'b.el'}, 'rationale': 'A suggests B (demo only).', 'source': 'authored', 'reviewStatus': 'draft', 'version': '0.1.0'}]}) + '\n'
    pk = json.dumps({'format': 'vibe-disease-pack/1', 'id': 'demo', 'version': '0.1.0', 'name': 'Demo pack', 'status': 'draft', 'parts': {
        'relations': [{'id': 'a.set', 'version': '0.1.0', 'checksum': sha(rs)}], 'cohortModules': [{'id': 'm', 'version': '0.1.0', 'checksum': sha('y')}]}}) + '\n'
    put('a.json', rs); put('packs/demo/pack.json', pk)
    for i, c in (('a.el', '8310-5'), ('b.el', '4548-4')): put(f'encyclopedia/{i}.json', el(i, c))
    put('encyclopedia/index.json', json.dumps({'entries': [{'id': i, 'type': 'encyclopedia-element', 'version': '0.1.0', 'path': f'encyclopedia/{i}.json', 'checksum': sha(el(i, c))} for i, c in (('a.el', '8310-5'), ('b.el', '4548-4'))]}))
    put('install-list.json', json.dumps({'format': 'vibe-market-install-list/1', 'entries': [
        {'id': 'a.set', 'kind': 'relation', 'version': '0.1.0', 'status': 'draft', 'title': 'A set', 'checksum': sha(rs), 'path': 'a.json', 'fits': ['vcf'], 'dataNeeds': []},
        {'id': 'demo', 'kind': 'pack', 'version': '0.1.0', 'status': 'draft', 'title': 'Demo pack', 'checksum': sha(pk), 'path': 'packs/demo/pack.json', 'fits': ['vcf'], 'dataNeeds': []}]}))
    os.makedirs(sc + '/slices'); json.dump({'format': 'vcf/installed-slices/1', 'slices': []}, open(sc + '/slices/installed.json', 'w'))
    return sc

def start(sc):
    p = subprocess.Popen(['node', ROOT + '/src/server/app.js', '--allow-admin', '--slices', sc + '/slices', '--market', sc + '/market', '--installed', sc + '/inst', '--port', '0'],
                         cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    for _ in range(50):
        m = re.search(r'VCF API on (http://\S+)', p.stdout.readline())
        if m: return p, m.group(1).rstrip('/')
    raise SystemExit('server did not start')

try:
    with sync_playwright() as pw:
        b = pw.chromium.launch()
        for w, h in ((1200, 800), (375, 740)):
            tag = f'{w}px'; sc = scratch(); p, url = start(sc)
            try:
                ctx = b.new_context(viewport={'width': w, 'height': h})
                pg = ctx.new_page(); errs = []
                pg.on('console', lambda m: errs.append(m.text) if m.type in ('error', 'warning') else None)
                pg.on('pageerror', lambda e: errs.append(str(e)))
                pg.on('requestfailed', lambda r: errs.append('failed ' + r.url))
                pg.on('request', lambda r: errs.append('outside ' + r.url) if not r.url.startswith(url) else None)
                pg.goto(url + '/ui/admin.html')
                pg.locator('#packs-status').filter(has_text='No pack is installed').wait_for()
                check(f'{tag} no pack yet, and it says how to get one', 'Install one from the Marketplace' in pg.inner_text('#packs-status') and pg.locator('#packs li').count() == 0)
                mk = pg.inner_text('#market')   # S12.15a: the contents are shown before anything is installed
                check(f'{tag} before installing, the Marketplace list says what the pack holds and what VCF installs', 'Contains 1 relation set, 1 Cohort module.' in mk and 'VCF installs: 1 relation set.' in mk and 'Not installed in VCF: 1 Cohort module.' in mk)
                pg.click('button[aria-label="Install Demo pack"]')
                pg.locator('#market-status').filter(has_text='Installed Demo pack').wait_for()
                check(f'{tag} the pack is now listed with its name and draft review state', 'Demo pack' in pg.inner_text('#packs') and 'draft, not reviewed' in pg.inner_text('#packs') and 'not active' in pg.inner_text('#packs'))
                check(f'{tag} the skipped part is named, not hidden', 'cohortModules m' in pg.inner_text('#packs') and 'Not installed here (1)' in pg.inner_text('#packs'))
                check(f'{tag} the Marketplace list no longer offers to install the pack again', pg.locator('button[aria-label="Install Demo pack"]').count() == 0)
                check(f'{tag} installing activated nothing', not pg.is_checked('input[value="a-signals-b"]'))
                pg.click('button[aria-label="Activate Demo pack"]')
                pg.locator('#packs-status').filter(has_text='is now active').wait_for()
                t = pg.inner_text('#packs')
                check(f'{tag} activated: demo OFF, the draft relation is on but hidden', '0 of 1 relation can suggest now, 1 hidden' in t and 'Deactivate' in t)
                pg.wait_for_function("document.querySelector('input[value=\"a-signals-b\"]') && document.querySelector('input[value=\"a-signals-b\"]').checked")
                check(f'{tag} its relation is ticked in the relation list, marked as not suggested now', 'not suggested now' in pg.inner_text('#relations'))
                pg.check('#demo-switch'); pg.locator('#demo-status').filter(has_text='Demo mode is on').wait_for()
                pg.locator('#packs').filter(has_text='1 of 1 relation can suggest now').wait_for()
                check(f'{tag} demo ON: the draft pack speaks', '1 of 1 relation can suggest now' in pg.inner_text('#packs'))
                check(f'{tag} no sideways scroll', pg.evaluate('document.documentElement.scrollWidth<=document.documentElement.clientWidth'))
                pg.screenshot(path=f'{OUT}/admin-packs-{tag}.png', full_page=True)
                pg.focus('button[aria-label="Deactivate Demo pack"]'); pg.keyboard.press('Enter')
                pg.locator('#packs-status').filter(has_text='is now not active').wait_for()
                pg.wait_for_function("!document.querySelector('input[value=\"a-signals-b\"]').checked")
                check(f'{tag} deactivated by keyboard: relation off again, pack not active', 'not active' in pg.inner_text('#packs') and not pg.is_checked('input[value="a-signals-b"]'))
                pg.check('input[value="a-signals-b"]')
                pg.click('button[aria-label="Activate Demo pack"]')
                check(f'{tag} unsaved relation ticks block the switch, in words', 'Save your relation choices first' in pg.inner_text('#packs-status') and 'not active' in pg.inner_text('#packs'))
                check(f'{tag} no page error, failed or outside request', not errs)
                if errs: print(errs)
                ctx.close()
            finally:
                p.terminate(); shutil.rmtree(sc, ignore_errors=True)
        b.close()
finally:
    pass
print('ALL PASS' if ok else 'FAILED'); sys.exit(0 if ok else 1)

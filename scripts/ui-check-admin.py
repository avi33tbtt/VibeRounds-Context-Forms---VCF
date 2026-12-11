# VCF admin screen: real-browser check at 1200px and 375px (S5.13d). Prototype. Synthetic data only.
# Needs Python Playwright (pip install playwright; playwright install chromium). Not part of npm test. Usage: python3 scripts/ui-check-admin.py [out-dir]
# Starts `node src/server/app.js --demo --allow-admin --slices <scratch> --market <empty> --port 0` with one slice that holds two form relations and one pathway
# relation (nothing but the first form relation activated), then checks: both group headings, the pathway relation named with its pathway, tick by keyboard,
# save, the pathway is on after a reload, no sideways scroll, no page error, no failed or outside request.
import subprocess, re, sys, json, os, tempfile, shutil
from playwright.sync_api import sync_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix='vcf-admin-shots-')
os.makedirs(OUT, exist_ok=True)
SC = tempfile.mkdtemp(prefix='vcf-admin-')
os.makedirs(SC + '/slices'); os.makedirs(SC + '/market')
json.dump({'format': 'vibe-market-install-list/1', 'entries': []}, open(SC + '/market/install-list.json', 'w'))
subprocess.run(['node', '-e', '''
const VS=require("./vendor/vcc/slice"),fs=require("fs");
const b=JSON.parse(fs.readFileSync("fixtures/slices/fever-dm2.slice.json","utf8"));
b.nodes.push({kind:"pathway",id:"dm",version:"0.1.0",name:"Diabetes pathway"});
b.relations.push({id:"dm2-signals-dm-pathway",relationType:"signals",from:{kind:"element",id:"dm.type-2-diabetes"},to:{kind:"pathway",id:"dm"},rationale:"Diabetes suggests the diabetes pathway (demo only).",source:"authored",reviewStatus:"draft",version:"0.1.0"});
delete b.checksum;b.checksum=VS.sliceChecksum(b);
fs.writeFileSync(process.argv[1]+"/slices/x.slice.json",JSON.stringify(b));
fs.writeFileSync(process.argv[1]+"/slices/installed.json",JSON.stringify({format:"vcf/installed-slices/1",slices:[b.id],activated:["fever-signals-body-temperature"]}));
''', SC], cwd=ROOT, check=True)
p = subprocess.Popen(['node', ROOT + '/src/server/app.js', '--demo', '--allow-admin', '--slices', SC + '/slices', '--market', SC + '/market', '--installed', SC + '/inst', '--port', '0'],
                     cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
url = None
for _ in range(50):
    m = re.search(r'VCF API on (http://\S+)', p.stdout.readline())
    if m: url = m.group(1).rstrip('/'); break
ok = True
def check(name, cond):
    global ok
    print(('PASS ' if cond else 'FAIL ') + name)
    ok = ok and bool(cond)
try:
    with sync_playwright() as pw:
        b = pw.chromium.launch()
        for w, h in ((1200, 800), (375, 740)):
            tag = f'{w}px'
            ctx = b.new_context(viewport={'width': w, 'height': h})
            pg = ctx.new_page(); errs = []
            pg.on('console', lambda m: errs.append(m.text) if m.type in ('error', 'warning') else None)
            pg.on('pageerror', lambda e: errs.append(str(e)))
            pg.on('requestfailed', lambda r: errs.append('failed ' + r.url))
            pg.on('request', lambda r: errs.append('outside ' + r.url) if not r.url.startswith(url) else None)
            pg.goto(url + '/ui/admin.html'); pg.wait_for_selector('#relations input')
            pg.locator('#market-status').filter(has_text='nothing').wait_for()
            heads = pg.eval_on_selector_all('#relations h3', 'e=>e.map(x=>x.textContent)')
            check(f'{tag} two group headings', heads == ['Form relations', 'Pathway relations'])
            groups = pg.evaluate("""()=>{const o={};let k=null;for(const n of document.getElementById('relations').children){if(n.tagName==='H3')k=n.textContent;else if(n.tagName==='LABEL')(o[k]=o[k]||[]).push(n.querySelector('input').value);}return o}""")
            check(f'{tag} pathway relation only under Pathway relations', groups.get('Pathway relations') == ['dm2-signals-dm-pathway'] and 'dm2-signals-dm-pathway' not in groups.get('Form relations', []))
            check(f'{tag} two form relations listed', len(groups.get('Form relations', [])) == 2)
            text = pg.inner_text('#relations')
            check(f'{tag} pathway named, not a form', 'pathway Diabetes pathway' in text and 'VCF only names it' in text)
            check(f'{tag} pathway starts off', not pg.is_checked('input[value="dm2-signals-dm-pathway"]'))
            pg.focus('input[value="dm2-signals-dm-pathway"]'); pg.keyboard.press('Space')
            check(f'{tag} tick by keyboard', pg.is_checked('input[value="dm2-signals-dm-pathway"]') and 'not saved' in pg.inner_text('#vcf-status'))
            check(f'{tag} no sideways scroll', pg.evaluate('document.documentElement.scrollWidth<=document.documentElement.clientWidth'))
            pg.screenshot(path=f'{OUT}/admin-{tag}.png', full_page=True)
            pg.click('#save'); pg.locator('#vcf-status').filter(has_text='Choices saved').wait_for()
            pg.reload(); pg.wait_for_selector('#relations input')
            check(f'{tag} pathway is on after reload', pg.is_checked('input[value="dm2-signals-dm-pathway"]'))
            pg.uncheck('input[value="dm2-signals-dm-pathway"]'); pg.click('#save')
            pg.locator('#vcf-status').filter(has_text='Choices saved').wait_for()
            check(f'{tag} switched off again', not pg.is_checked('input[value="dm2-signals-dm-pathway"]'))
            check(f'{tag} no page error, failed or outside request', not errs)
            if errs: print(errs)
            ctx.close()
        b.close()
finally:
    p.terminate(); shutil.rmtree(SC, ignore_errors=True)
print('ALL PASS' if ok else 'FAILED'); sys.exit(0 if ok else 1)

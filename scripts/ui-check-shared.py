# VCF shared look: real-browser check at 1280px and 390px, light and dark (S5.05, EMR-1). Prototype. Synthetic data only.
# Needs Python Playwright (pip install playwright; playwright install chromium). Not part of npm test. Usage: python3 scripts/ui-check-shared.py [out-dir]
# Starts `node src/server/app.js --demo --port 0`, drives the Fill page (fever Bundle, open form, 38.5, submit), and fails on sideways scroll,
# a console error or failed request (a CSP block shows up here), or a button/input under 44px. Screenshots go to out-dir (default: a temp folder).
import subprocess, re, sys, json, os, tempfile
from playwright.sync_api import sync_playwright
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT=sys.argv[1] if len(sys.argv)>1 else tempfile.mkdtemp(prefix='vcf-shots-')
os.makedirs(OUT,exist_ok=True)
p=subprocess.Popen(['node',ROOT+'/src/server/app.js','--demo','--port','0'],cwd=ROOT,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
url=None
for _ in range(50):
    line=p.stdout.readline()
    m=re.search(r'VCF API on (http://\S+)',line)
    if m: url=m.group(1).rstrip('/'); break
print('server',url)
ok=True
with sync_playwright() as pw:
    b=pw.chromium.launch()
    for scheme in ('light','dark'):
        for w,h in ((1280,800),(390,844)):
            ctx=b.new_context(viewport={'width':w,'height':h},color_scheme=scheme)
            pg=ctx.new_page(); errs=[]
            pg.on('console',lambda m: errs.append(m.text) if m.type in('error','warning') else None)
            pg.on('pageerror',lambda e: errs.append(str(e)))
            pg.on('requestfailed',lambda r: errs.append('failed '+r.url))
            pg.goto(url+'/ui/fill.html'); pg.wait_for_load_state('networkidle')
            pg.set_input_files('#vcf-file',ROOT+'/fixtures/bundles/fever-no-temperature.json')
            pg.wait_for_selector('.vcf-card'); pg.click('.vcf-open'); pg.wait_for_selector('#vcf-form input')
            pg.fill('#vcf-form input','38.5'); pg.click('.vcf-submit'); pg.wait_for_selector('.vcf-result')
            r=pg.evaluate('''()=>{const cs=getComputedStyle(document.body),rt=getComputedStyle(document.documentElement);
              return {bg:cs.backgroundColor,fg:cs.color,tok:rt.getPropertyValue('--bg').trim(),
              sw:document.documentElement.scrollWidth,iw:innerWidth,font:cs.fontFamily.slice(0,20),
              banner:getComputedStyle(document.querySelector('.vcf-banner')).backgroundColor,
              btn:getComputedStyle(document.querySelector('.vcf-open')).backgroundColor,
              minbtn:Math.min(...[...document.querySelectorAll('button,input')].map(e=>e.getBoundingClientRect().height))}}''')
            pg.screenshot(path=f'{OUT}/fill-{w}-{scheme}.png',full_page=True)
            good = r['sw']<=r['iw'] and not errs and r['minbtn']>=44
            ok &= good
            print(('PASS' if good else 'FAIL'),w,scheme,json.dumps(r),errs[:3])
            ctx.close()
    b.close()
p.kill()
sys.exit(0 if ok else 1)

# VCF shared look: real-browser check at 1280px and 390px, light and dark (S5.05, EMR-1). Prototype. Synthetic data only.
# Needs Python Playwright (pip install playwright; playwright install chromium). Not part of npm test. Usage: python3 scripts/ui-check-shared.py [out-dir]
# Pages: fill.html (fever flow), builder.html (fill fields, add an item, check and preview), preview.html (opened from disk: fill the first field, submit), llm.html (save settings in the browser, search demo concepts; no call to openrouter.ai).
# Starts `node src/server/app.js --demo --allow-authoring --root <throwaway copy> --port 0`, drives the Fill page (fever Bundle, open form, 38.5, submit), and fails on sideways scroll,
# a console error or failed request (a CSP block shows up here), or a button/input under 44px. Screenshots go to out-dir (default: a temp folder).
import subprocess, re, sys, json, os, tempfile, shutil
from playwright.sync_api import sync_playwright
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT=sys.argv[1] if len(sys.argv)>1 else tempfile.mkdtemp(prefix='vcf-shots-')
os.makedirs(OUT,exist_ok=True)
SCRATCH=tempfile.mkdtemp(prefix='vcf-root-')   # a throwaway copy, so authoring can never write into the repo
for d in ('forms','relationships','mappings','released','fixtures','slices'):
    if os.path.isdir(ROOT+'/'+d): shutil.copytree(ROOT+'/'+d,SCRATCH+'/'+d)
# S5.09/S5.11: VCF suggests only from installed AND activated slice relations, so the throwaway copy activates every signals relation (the shipped repo stays not activated).
_il=SCRATCH+'/slices/installed.json'
if os.path.isfile(_il):
    _l=json.load(open(_il)); _act=[]
    for _sid in _l.get('slices',[]):
        _f=SCRATCH+'/slices/'+_sid.replace('when.','',1)+'.json'
        for _n in os.listdir(SCRATCH+'/slices'):
            if _n.endswith('.slice.json'):
                _s=json.load(open(SCRATCH+'/slices/'+_n))
                if _s.get('id')==_sid: _act+=[r['id'] for r in _s.get('relations',[]) if r.get('relationType')=='signals']
    _l['activated']=sorted(set(_act)); json.dump(_l,open(_il,'w'))
p=subprocess.Popen(['node',ROOT+'/src/server/app.js','--demo','--allow-authoring','--root',SCRATCH,'--port','0'],cwd=ROOT,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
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
            for page in ('fill','builder','llm','preview'):
                errs.clear()
                pg.goto(('file://'+ROOT+'/ui/preview.html') if page=='preview' else (url+'/ui/'+page+'.html')); pg.wait_for_load_state('networkidle')
                if page=='fill':
                    pg.set_input_files('#vcf-file',ROOT+'/fixtures/bundles/fever-no-temperature.json')
                    pg.wait_for_selector('.vcf-card'); pg.click('.vcf-open'); pg.wait_for_selector('#vcf-form input')
                    pg.fill('#vcf-form input','38.5'); pg.click('.vcf-submit'); pg.wait_for_selector('.vcf-result')
                    probe='.vcf-open'
                elif page=='preview':
                    pg.locator('#root input').first.fill('38.5'); pg.click('.vcf-submit'); pg.wait_for_selector('.vcf-result')
                    probe='.vcf-submit'   # opened from disk, no server
                elif page=='llm':
                    pg.fill('#llm-key','test-key-not-real'); pg.fill('#llm-model','provider/model:free'); pg.click('#llm-save'); pg.wait_for_function("document.querySelector('#llm-status').textContent.trim().length>0")
                    pg.fill('#d-q','fever'); pg.click('#d-search'); pg.wait_for_selector('#d-results li')
                    probe='#llm-save'   # nothing is sent to openrouter.ai: Test, Draft and Propose are not pressed
                else:
                    pg.fill('#f-id','demo-temp'); pg.fill('#f-title','Demo temperature'); pg.fill('#f-by','Checker')
                    pg.fill('#i-link','temp'); pg.fill('#i-text','Temperature'); pg.fill('#i-code','8310-5'); pg.fill('#i-unit','Cel'); pg.select_option('#i-kind','measurement')
                    pg.click('#i-add'); pg.click('#b-check'); pg.wait_for_selector('#rendered form')
                    probe='#i-add'
                r=pg.evaluate("""(probe)=>{const cs=getComputedStyle(document.body),rt=getComputedStyle(document.documentElement);
                  return {bg:cs.backgroundColor,fg:cs.color,tok:rt.getPropertyValue('--bg').trim(),
                  sw:document.documentElement.scrollWidth,iw:innerWidth,
                  banner:getComputedStyle(document.querySelector('.vcf-banner')).backgroundColor,
                  btn:getComputedStyle(document.querySelector(probe)).backgroundColor,
                  minbtn:Math.min(...[...document.querySelectorAll('button,input:not([type=checkbox]),select')].map(e=>e.getBoundingClientRect().height))}}""",probe)
                pg.screenshot(path=f'{OUT}/{page}-{w}-{scheme}.png',full_page=True)
                good = r['sw']<=r['iw'] and not errs and r['minbtn']>=44 and r['bg']!='rgba(0, 0, 0, 0)'
                ok &= good
                print(('PASS' if good else 'FAIL'),page,w,scheme,json.dumps(r),errs[:3])
            ctx.close()
    b.close()
p.kill()
sys.exit(0 if ok else 1)

'use strict';
// S12.08d: disease packs section. S5.10c: the admin screen over GET and PUT /admin/relations. S5.16d: browse and install over GET /admin/market and POST /admin/market/install. Text is set with textContent only.
(() => {
  const $ = id => document.getElementById(id);
  const box = $('relations'), save = $('save'), status = $('vcf-status');
  const WHY = { 'draft-hidden': 'draft, so hidden unless VCF runs in demo mode', 'no-form': 'no form fits it', 'several-forms': 'more than one form fits it', 'no-trigger-code': 'no code can trigger it', 'target-not-an-element': 'its target is not an element', 'no-pathway-node': 'the pathway is not in the installed slice' };
  const market = $('market'), marketStatus = $('market-status');
  let dirty = false, slices = [];   // unsaved ticks; slice ids VCF lists now
  const say = text => { status.textContent = text; };
  const el = (tag, text, cls) => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; return e; };

  function show(data) {
    dirty = false; slices = data.slices;
    box.replaceChildren(el('legend', 'Relations'));
    const groups = [['form', 'Form relations', 'Each suggests a form.'], ['pathway', 'Pathway relations', 'Each recommends a pathway from the Marketplace. VCF only names it; it does not run it.'], ['analytics-spec', 'Case analytic relations', 'Each recommends a Case analytic from the Marketplace. VCF only names it; it does not run it.'], ['module', 'Cohort module relations', 'Each recommends a Cohort disease module from the Marketplace. VCF only names it; it does not run it.']];
    for (const [kind, title, help] of groups) {
      const mine = data.relations.filter(r => (r.kind || 'form') === kind);
      if (!mine.length) continue;
      box.append(el('h3', title), el('p', help, 'vcf-meta'));
      for (const r of mine) {
        const label = document.createElement('label');
        const tick = document.createElement('input');
        tick.type = 'checkbox'; tick.value = r.id; tick.checked = r.on;
        tick.addEventListener('change', () => { dirty = true; say('Changes not saved.'); });
        label.append(tick, ` ${r.rationale || r.id}`);
        const notes = [r.id, r.reviewStatus === 'reviewed' ? 'reviewed' : `${r.reviewStatus}, not reviewed`];
        if (kind === 'pathway') notes.push(`pathway ${r.targetName || r.target}`);
        if (kind === 'analytics-spec') notes.push(`analytics-spec ${r.targetName || r.target}`);
        if (kind === 'module') notes.push(`module ${r.targetName || r.target}`);
        if (r.notUsed) notes.push(`not suggested now: ${WHY[r.notUsed] || r.notUsed}`);
        box.append(label, el('p', notes.join('; '), 'vcf-meta'));
      }
    }
    box.hidden = save.hidden = !data.relations.length;
    const problems = data.problems.map(p => `${p.id} (${p.reason})`).join(', ');
    return (data.relations.length ? '' : 'No relations are installed. ') + (problems ? `Problems: ${problems}.` : '');
  }

  async function call(options, url = '/admin/relations') {
    const res = await fetch(url, options);
    if (res.status === 404) throw new Error('Admin is off. Start VCF with --allow-admin on this machine.');
    const body = await res.json();
    if (!res.ok) throw new Error(body.error.message);
    return body;
  }

  save.addEventListener('click', async () => {
    save.disabled = true;
    const activated = [...box.querySelectorAll('input')].filter(i => i.checked).map(i => i.value);
    try {
      const note = show(await call({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ activated }) }));
      say(`Choices saved. ${note}`);
    } catch (e) { say(`Not saved. ${e.message}`); }
    save.disabled = false;
  });

  // S12.15a: a pack's parts in words, and which of them this VCF installs. Text only; nothing here marks anything reviewed.
  const LIST_NAME = { relations: 'relation set', forms: 'form', pathways: 'pathway', caseProfiles: 'Case profile', caseModules: 'Case module', cohortModules: 'Cohort module', elements: 'element' };
  function packContents(c) {
    if (!c) return 'Contents could not be read from the Marketplace file.';
    const name = (l, n) => `${n} ${LIST_NAME[l] || l}${n === 1 ? '' : 's'}`;
    const here = c.parts.filter(x => x.here), other = c.parts.filter(x => !x.here);
    const bits = [`Contains ${c.parts.length ? c.parts.map(x => name(x.list, x.count)).join(', ') : 'no parts'}.`];
    bits.push(here.length ? `VCF installs: ${here.map(x => name(x.list, x.count)).join(', ')}.` : 'VCF installs nothing from it.');
    if (other.length) bits.push(`Not installed in VCF: ${other.map(x => name(x.list, x.count)).join(', ')}.`);
    if (c.dependsOn.length) bits.push(`Depends on: ${c.dependsOn.join(', ')}.`);
    return bits.join(' ');
  }

  function showMarket(data) {
    market.replaceChildren(...data.offered.map(item => {
      const li = document.createElement('li');
      const have = data.installed.find(x => x.kind === item.kind && x.id === item.id);
      const current = have && have.checksum === item.checksum && (item.kind === 'pack' || slices.includes(have.slice));   // a pack has no slice of its own (S12.08d)
      const state = current ? 'installed' : have && have.checksum !== item.checksum ? `installed version ${have.version} differs` : 'not installed';
      li.append(el('strong', item.title), el('p', `${item.id}; ${item.kind}; version ${item.version}; ${item.draft ? `${item.status}, not reviewed` : item.status}; ${state}`, 'vcf-meta'));
      if (item.kind === 'pack') li.append(el('p', packContents(item.contents), 'vcf-meta'));   // S12.15a: what is inside, before installing
      if (!current) {
        const button = el('button', have ? 'Update' : 'Install');
        button.type = 'button';
        button.setAttribute('aria-label', `${button.textContent} ${item.title}`);
        button.addEventListener('click', () => install(item, button));
        li.append(button);
      }
      return li;
    }));
    return data.offered.length ? '' : 'The Marketplace offers nothing to VCF.';
  }

  const loadMarket = () => call(undefined, '/admin/market').then(showMarket);

  async function install(item, button) {
    if (dirty) { marketStatus.textContent = 'Save your relation choices first, then install.'; return; }
    button.disabled = true;
    try {
      await call({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: item.kind, id: item.id, version: item.version }) }, '/admin/market/install');
    } catch (e) { marketStatus.textContent = `Not installed. ${e.message}`; button.disabled = false; return; }
    try {
      say(show(await call()));
      await loadMarket();
      await loadPacks();
      marketStatus.textContent = `Installed ${item.title}. Nothing new is activated; tick relations below and save.`;
    } catch (e) { marketStatus.textContent = `Installed, but the page could not refresh. ${e.message}`; }
  }


  // S12.08d: disease packs over GET and PUT /admin/packs. Review state is the pack's own; nothing here marks anything reviewed.
  const packsBox = $('packs'), packsStatus = $('packs-status');
  const reviewText = p => (p.status === 'reviewed' || p.status === 'published' ? p.status : `${p.status}, not reviewed`);
  function showPacks(list) {
    packsBox.replaceChildren(...list.packs.map(p => {
      const li = document.createElement('li');
      const state = p.on ? (p.relations === 0 ? 'active (it has no relations to switch on)' : `active: ${p.speaking} of ${p.relations} ${p.relations === 1 ? 'relation' : 'relations'} can suggest now${p.hidden ? `, ${p.hidden} hidden (draft, demo mode is off)` : ''}`) : 'not active';
      li.append(el('strong', p.title || p.id), el('p', `${p.id}; version ${p.version}; ${reviewText(p)}; ${state}`, 'vcf-meta'));
      if (p.skipped.length) {
        const names = p.skipped.map(x => `${x.list} ${x.id}`).join(', ');
        li.append(el('p', `Not installed here (${p.skipped.length}): ${names}. ${[...new Set(p.skipped.map(x => x.reason.charAt(0).toUpperCase() + x.reason.slice(1)))].join('; ')}.`, 'vcf-meta'));
      }
      const button = el('button', p.on ? 'Deactivate' : 'Activate');
      button.type = 'button';
      button.setAttribute('aria-label', `${button.textContent} ${p.title || p.id}`);
      button.addEventListener('click', () => switchPack(p, button));
      li.append(button);
      return li;
    }));
    return list.packs.length ? '' : 'No pack is installed. Install one from the Marketplace list above.';
  }
  const loadPacks = () => call(undefined, '/admin/packs').then(showPacks).then(note => { packsStatus.textContent = note; }).catch(e => { packsStatus.textContent = e.message; });
  async function switchPack(p, button) {
    if (dirty) { packsStatus.textContent = 'Save your relation choices first, then switch a pack.'; return; }
    button.disabled = true;
    try {
      showPacks(await call({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pack: p.id, on: !p.on }) }, '/admin/packs'));
    } catch (e) { packsStatus.textContent = `Not changed. ${e.message}`; button.disabled = false; return; }
    packsStatus.textContent = `${p.title || p.id} is now ${p.on ? 'not active' : 'active'}.`;
    try { say(show(await call())); } catch (e) { packsStatus.textContent += ` The relation list could not refresh. ${e.message}`; }
  }

  // S12.03: demo mode switch (no restart). Only draft relations are affected; reviewed ones work either way.
  const demoSwitch = $('demo-switch'), demoBanner = $('demo-banner'), demoStatus = $('demo-status');
  const showDemo = d => { demoSwitch.checked = d.demo; demoBanner.hidden = !d.demo; demoSwitch.disabled = false; demoStatus.textContent = d.demo ? 'Demo mode is on.' + (d.initial ? '' : ' It goes back to off when VCF restarts.') : 'Demo mode is off. Only reviewed relations suggest.'; };
  demoSwitch.addEventListener('change', async () => {
    const want = demoSwitch.checked; demoSwitch.disabled = true;
    try {
      showDemo(await call({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ demo: want }) }, '/admin/demo'));
      say(show(await call()));
      await loadPacks();
    } catch (e) { demoSwitch.checked = !want; demoSwitch.disabled = false; demoStatus.textContent = `Not changed. ${e.message}`; }
  });
  call(undefined, '/admin/demo').then(showDemo).catch(e => { demoStatus.textContent = e.message; });

  call().then(data => say(show(data))).catch(e => say(e.message))
    .then(loadMarket).then(note => { marketStatus.textContent = note; }).catch(e => { marketStatus.textContent = e.message; })
    .then(loadPacks);
})();

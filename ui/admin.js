'use strict';
// S5.10c: the admin screen over GET and PUT /admin/relations. Text is set with textContent only.
(() => {
  const $ = id => document.getElementById(id);
  const box = $('relations'), save = $('save'), status = $('vcf-status');
  const WHY = { 'draft-hidden': 'draft, so hidden unless VCF runs in demo mode', 'no-form': 'no form fits it', 'several-forms': 'more than one form fits it', 'no-trigger-code': 'no code can trigger it', 'target-not-an-element': 'its target is not an element' };
  const say = text => { status.textContent = text; };
  const el = (tag, text, cls) => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; return e; };

  function show(data) {
    box.replaceChildren(el('legend', 'Relations'));
    for (const r of data.relations) {
      const label = document.createElement('label');
      const tick = document.createElement('input');
      tick.type = 'checkbox'; tick.value = r.id; tick.checked = r.on;
      tick.addEventListener('change', () => say('Changes not saved.'));
      label.append(tick, ` ${r.rationale || r.id}`);
      const notes = [r.id, r.reviewStatus === 'reviewed' ? 'reviewed' : `${r.reviewStatus}, not reviewed`];
      if (r.notUsed) notes.push(`not suggested now: ${WHY[r.notUsed] || r.notUsed}`);
      box.append(label, el('p', notes.join('; '), 'vcf-meta'));
    }
    box.hidden = save.hidden = !data.relations.length;
    const problems = data.problems.map(p => `${p.id} (${p.reason})`).join(', ');
    return (data.relations.length ? '' : 'No relations are installed. ') + (problems ? `Problems: ${problems}.` : '');
  }

  async function call(options) {
    const res = await fetch('/admin/relations', options);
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

  call().then(data => say(show(data))).catch(e => say(e.message));
})();

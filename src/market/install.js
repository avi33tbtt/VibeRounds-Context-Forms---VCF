'use strict';
// S5.16a: what the Marketplace offers VCF, and installing one item. PROTOTYPE. Synthetic data only.
// Reads <marketDir>/install-list.json (format vibe-market-install-list/1) of a local Marketplace folder; no network.
//   offered(marketDir) -> [{ kind, id, version, status, draft, title, path, checksum, dataNeeds }]  entries that fit "vcf"
//   loadRecord(dir)    -> { format, items }   what is installed (<dir>/installed.json)
//   install({ marketDir, dir }, { kind, id, version }, { at }) -> record. Checks the sha256, keeps a pinned copy, records when.
// Installing is NOT activating: nothing here is read by /suggest (S5.16c, S5.11); the server installs through add-slice.js (S5.16c2). Only "relation" and (S12.08b) "pack" can be installed today.
// Self-test:  node src/market/install.js --selftest
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LIST_FORMAT = 'vibe-market-install-list/1';
const FORMAT = 'vcf/market-installed/1';
const INSTALLABLE = ['relation', 'pack'];   // S12.08b: a pack is installed by add-pack.js (its relation parts), never by install() alone
const ID = /^[a-z0-9][a-z0-9.-]*$/, VERSION = /^[A-Za-z0-9][A-Za-z0-9.+-]*$/, SHA = /^sha256:[0-9a-f]{64}$/;

class MarketError extends Error { constructor(code, message) { super(message); this.code = code; } }
const fail = (code, message) => { throw new MarketError(code, message); };

function offered(marketDir) {
  let list;
  try { list = JSON.parse(fs.readFileSync(path.join(marketDir, 'install-list.json'), 'utf8')); } catch (e) { fail('no-list', 'the Marketplace install list is missing or not JSON'); }
  if (!list || list.format !== LIST_FORMAT || !Array.isArray(list.entries)) fail('bad-list', 'the Marketplace install list has an unknown format');
  const seen = new Set();
  return list.entries.filter(e => e && Array.isArray(e.fits) && e.fits.includes('vcf')).map(e => {
    const key = `${e.kind}|${e.id}|${e.version}`;
    if (!ID.test(e.kind) || !ID.test(e.id) || !VERSION.test(e.version) || !SHA.test(e.checksum) || typeof e.path !== 'string' || seen.has(key)) fail('bad-list', 'the Marketplace install list has a bad or repeated entry');
    seen.add(key);
    return { kind: e.kind, id: e.id, version: e.version, status: String(e.status || 'draft'), draft: e.status !== 'reviewed' && e.status !== 'published', title: typeof e.title === 'string' ? e.title : e.id, path: e.path, checksum: e.checksum, dataNeeds: Array.isArray(e.dataNeeds) ? e.dataNeeds : [] };
  });
}

// The bytes of a listed file: inside the Marketplace folder (also after links), with the listed checksum.
function verifiedBytes(marketDir, item) {
  let bytes;
  try {
    const root = fs.realpathSync(marketDir);
    const file = fs.realpathSync(path.resolve(root, item.path));
    if (!file.startsWith(root + path.sep)) fail('bad-path', 'the listed file is outside the Marketplace folder; nothing installed');
    bytes = fs.readFileSync(file);
  } catch (e) { if (e instanceof MarketError) throw e; fail('no-file', 'the listed file cannot be read; nothing installed'); }
  if (`sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}` !== item.checksum) fail('checksum-mismatch', 'the file does not match its checksum; nothing installed');
  return bytes;
}

function loadRecord(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, 'installed.json'), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { format: FORMAT, items: [] }; throw e; }
  let r;
  try { r = JSON.parse(text); } catch (e) { r = null; }
  if (!r || r.format !== FORMAT || !Array.isArray(r.items)) fail('bad-record', 'the installed record is damaged; nothing was changed');
  return r;
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, data);
  fs.renameSync(`${file}.tmp`, file);
}

// extra (S5.16c2): more fields for the record item (the slice id and the pinned elements); add-slice.js passes them.
function install({ marketDir, dir }, { kind, id, version } = {}, { at = new Date().toISOString(), extra = {} } = {}) {
  const record = loadRecord(dir);
  const item = offered(marketDir).find(x => x.kind === kind && x.id === id && x.version === version);
  if (!item) fail('not-offered', 'the Marketplace does not offer that item to VCF');
  if (!INSTALLABLE.includes(item.kind)) fail('not-installable', 'VCF cannot install this kind yet');
  const bytes = verifiedBytes(marketDir, item);
  const copy = `${item.kind}/${item.id}.${item.checksum.slice(7)}.json`;
  write(path.join(dir, copy), bytes);   // also repairs a damaged copy of the same pin
  const old = record.items.find(x => x.kind === kind && x.id === id);
  if (old && old.checksum === item.checksum && Object.keys(extra).every(k => JSON.stringify(old[k]) === JSON.stringify(extra[k]))) return record;
  const next = { format: FORMAT, items: [...record.items.filter(x => x !== old), { kind, id, version, status: item.status, title: item.title, checksum: item.checksum, copy, at, ...extra }] };
  write(path.join(dir, 'installed.json'), JSON.stringify(next, null, 2) + '\n');
  return next;
}

module.exports = { MarketError, offered, loadRecord, install, verifiedBytes, write };

if (require.main === module && process.argv.includes('--selftest')) {
  const assert = require('assert');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-market-'));
  const marketDir = path.join(tmp, 'market'), dir = path.join(tmp, 'installed'), o = { marketDir, dir };
  const body = '{"a":1}\n', checksum = `sha256:${crypto.createHash('sha256').update(body).digest('hex')}`;
  const entry = { id: 'a.set', kind: 'relation', version: '0.1.0', status: 'draft', checksum, path: 'a.json', fits: ['vcf'], dataNeeds: [] };
  const list = entries => write(path.join(marketDir, 'install-list.json'), JSON.stringify({ format: LIST_FORMAT, entries }));
  const pick = { kind: 'relation', id: 'a.set', version: '0.1.0' };
  try {
    assert.throws(() => offered(marketDir), { code: 'no-list' });
    write(path.join(marketDir, 'a.json'), body);
    list([entry, { ...entry, id: 'other', fits: ['case'] }]);
    assert.deepStrictEqual(offered(marketDir).map(x => [x.id, x.draft]), [['a.set', true]]);
    assert.throws(() => install(o, { ...pick, id: 'other' }), { code: 'not-offered' });
    write(path.join(marketDir, 'a.json'), '{"a":2}\n');
    assert.throws(() => install(o, pick), { code: 'checksum-mismatch' });
    assert.ok(!fs.existsSync(dir), 'an altered file leaves nothing behind');
    write(path.join(marketDir, 'a.json'), body);
    const r = install(o, pick, { at: '2026-12-10T00:00:00Z' });
    assert.strictEqual(fs.readFileSync(path.join(dir, r.items[0].copy), 'utf8'), body);
    assert.deepStrictEqual(install(o, pick), r, 'same pin twice records nothing new');
    write(path.join(tmp, 'outside.json'), body);
    list([{ ...entry, path: '../outside.json' }]);
    assert.throws(() => install(o, pick), { code: 'bad-path' });
    list([{ ...entry, kind: 'form' }]);
    assert.throws(() => install(o, { ...pick, kind: 'form' }), { code: 'not-installable' });
    list([entry, entry]);
    assert.throws(() => offered(marketDir), { code: 'bad-list' });
    write(path.join(dir, 'installed.json'), 'x');
    assert.throws(() => loadRecord(dir), { code: 'bad-record' });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log('src/market/install.js selftest: ok');
}

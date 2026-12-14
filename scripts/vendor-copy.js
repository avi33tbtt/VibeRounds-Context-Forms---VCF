'use strict';
// Copies chosen files from the sibling repos into vendor/ with a provenance header, and writes vendor/PROVENANCE.json.
// Usage: node scripts/vendor-copy.js <dir-containing-the-cloned-repos> [--only <dest, e.g. vendor/vcc/slice.js>]
// The source bytes are kept exactly; only a header block is added in front. Never edit vendored files by hand:
// change the source repo and run this again (new commit = new provenance).
// Adapted from VibeRounds-Clinical-Connectome-VCC-FHIR scripts/vendor-copy.js (commit f8448fcbd193cc2959c390944b6f0dc813c1cebf).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const END = '// ---- end of vendored header ----\n';
const FORMAT = 'vcf/vendor-provenance/1';
const REPOS = {
  case: { name: 'VibeRounds-Case-Based-Clinical-Analytics-App', slug: 'avi33tbtt/VibeRounds-Case-Based-Clinical-Analytics-App' },
  cohort: { name: 'VibeRounds-Clinical-Analytics-App', slug: 'avi33tbtt/VibeRounds-Clinical-Analytics-App' },
  vcc: { name: 'VibeRounds-Clinical-Connectome-VCC-FHIR', slug: 'avi33tbtt/VibeRounds-Clinical-Connectome-VCC-FHIR' },
  market: { name: 'Vibe-Rounds---Marketplace', slug: 'avi33tbtt/Vibe-Rounds---Marketplace' }
};
const FILES = [
  { repo: 'case', src: 'import-core.js', dest: 'vendor/case-app/import-core.js', why: 'T-061/T-080 Bundle, array and single-resource parsing (docs/REUSE-MAP.md section 3a)' },
  // F-045 (Q1 = option a): only the element mapping, as a line-range snippet; server.js itself needs Express and pg and is never vendored whole.
  { repo: 'case', src: 'server.js', lines: [[225, 241], [258, 287]], dest: 'vendor/case-app/map-resource.snippet.js', why: 'T-080 the real FHIR element mapping (stripRef, cleanStr, safeDate, safeTs, safeNum, safeJson, mapResource), REUSE-MAP Q1' },
  // T-080b: the cohort app has the same mapping inline in its import route (not exported): the helpers and the Observation case only.
  { repo: 'cohort', src: 'server.js', lines: [[20, 36], [801, 811]], dest: 'vendor/cohort-app/observation-case.snippet.js', why: 'T-080b the cohort app\'s Observation mapping (inline in POST /api/import-fhir) and its helpers' },
  // S5.12c2b: the connectome modules (S5.09d1) are listed here so they are re-vendored by this script, never by hand. `selftestNote` keeps their committed header wording.
  { repo: 'vcc', src: 'src/connectome/matcher.js', dest: 'vendor/vcc/matcher.js', selftestNote: true, why: 'S5.09d1 matcher' },
  { repo: 'vcc', src: 'src/connectome/slice.js', dest: 'vendor/vcc/slice.js', selftestNote: true, why: 'S5.09d1 slice validation, checksum and merge' },
  { repo: 'vcc', src: 'src/connectome/when.js', dest: 'vendor/vcc/when.js', selftestNote: true, why: 'S5.09d1 when conditions' },
  // S28.03: the one schema of package format v2. No governance-policy.json is copied, so here the policy reads as 0 = unclear.
  { repo: 'market', src: 'scripts/package-v2-schema.js', dest: 'vendor/market/package-v2-schema.js', why: 'S28.03 validate a v2 package the same way the Marketplace does' },
  { repo: 'vcc', src: 'src/marketplace/reader.js', dest: 'vendor/vcc/reader.js', why: 'T-091 verifies the Marketplace-shaped export (sha256 of every listed file)' }
];
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

function main(base, only) {
  if (!base) throw new Error('Usage: node scripts/vendor-copy.js <dir with cloned repos>');
  const root = path.join(__dirname, '..');
  const out = { format: FORMAT, headerEnd: END.trim(), files: [] };
  for (const f of FILES) {
    if (only && f.dest !== only) continue;   // --only <dest>: re-vendor one file, keep every other record as it is
    const repo = REPOS[f.repo], dir = path.join(base, repo.name);
    const commit = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD']).toString().trim();
    const whole = fs.readFileSync(path.join(dir, f.src));
    let src = whole;
    if (f.lines) {   // a snippet: the listed 1-based line ranges, joined in order; its sha256 is the 'source' sha256 (the whole file's is kept apart)
      const all = whole.toString('utf8').split('\n');
      src = Buffer.from(f.lines.map(([a, b]) => all.slice(a - 1, b).join('\n')).join('\n') + '\n');
    }
    const header = [
      '// VENDORED FILE. DO NOT EDIT BY HAND.',
      `// Source repo: https://github.com/${repo.slug}`,
      `// Source path: ${f.src}`,
      ...(f.lines ? [`// Source lines: ${f.lines.map(r => r.join('-')).join(', ')} (a snippet; the sha256 below is of the snippet, the whole file's is in vendor/PROVENANCE.json)`] : []),
      `// Source commit: ${commit}`,
      `// Source sha256: ${sha(src)}`,
      f.selftestNote ? '// Its own --selftest needs VCC fixtures and is not run here. Prototype, synthetic data only. See vendor/PROVENANCE.json.' : '// Prototype, synthetic data only. See vendor/PROVENANCE.json and docs/REUSE-MAP.md.',
      END
    ].join('\n');
    const body = Buffer.concat([Buffer.from(header), src]);
    const dest = path.join(root, f.dest);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
    out.files.push({ path: f.dest, repo: repo.slug, sourcePath: f.src, commit, sourceSha256: sha(src), ...(f.lines ? { sourceLines: f.lines, fullSourceSha256: sha(whole) } : {}), vendoredSha256: sha(body), bytes: body.length, why: f.why });
  }
  if (only) {
    if (!out.files.length) throw new Error('--only: ' + only + ' is not a file this script vendors');
    const old = JSON.parse(fs.readFileSync(path.join(root, 'vendor', 'PROVENANCE.json'), 'utf8'));
    out.files = old.files.some(x => x.path === only) ? old.files.map(x => x.path === only ? out.files[0] : x) : [...old.files, out.files[0]];
  }
  fs.writeFileSync(path.join(root, 'vendor', 'PROVENANCE.json'), JSON.stringify(out, null, 2) + '\n');
  console.log('vendored ' + out.files.length + ' file(s)');
}
if (require.main === module) { const i = process.argv.indexOf('--only'); main(process.argv[2], i > 0 ? process.argv[i + 1] : undefined); }
module.exports = { END, FORMAT };

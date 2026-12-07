'use strict';
// Copies chosen files from the sibling repos into vendor/ with a provenance header, and writes vendor/PROVENANCE.json.
// Usage: node scripts/vendor-copy.js <dir-containing-the-cloned-repos>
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
  vcc: { name: 'VibeRounds-Clinical-Connectome-VCC-FHIR', slug: 'avi33tbtt/VibeRounds-Clinical-Connectome-VCC-FHIR' }
};
const FILES = [
  { repo: 'case', src: 'import-core.js', dest: 'vendor/case-app/import-core.js', why: 'T-061/T-080 Bundle, array and single-resource parsing (docs/REUSE-MAP.md section 3a)' },
  // F-045 (Q1 = option a): only the element mapping, as a line-range snippet; server.js itself needs Express and pg and is never vendored whole.
  { repo: 'case', src: 'server.js', lines: [[225, 241], [258, 287]], dest: 'vendor/case-app/map-resource.snippet.js', why: 'T-080 the real FHIR element mapping (stripRef, cleanStr, safeDate, safeTs, safeNum, safeJson, mapResource), REUSE-MAP Q1' },
  // T-080b: the cohort app has the same mapping inline in its import route (not exported): the helpers and the Observation case only.
  { repo: 'cohort', src: 'server.js', lines: [[20, 36], [801, 811]], dest: 'vendor/cohort-app/observation-case.snippet.js', why: 'T-080b the cohort app\'s Observation mapping (inline in POST /api/import-fhir) and its helpers' },
  { repo: 'vcc', src: 'src/marketplace/reader.js', dest: 'vendor/vcc/reader.js', why: 'T-091 verifies the Marketplace-shaped export (sha256 of every listed file)' }
];
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

function main(base) {
  if (!base) throw new Error('Usage: node scripts/vendor-copy.js <dir with cloned repos>');
  const root = path.join(__dirname, '..');
  const out = { format: FORMAT, headerEnd: END.trim(), files: [] };
  for (const f of FILES) {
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
      '// Prototype, synthetic data only. See vendor/PROVENANCE.json and docs/REUSE-MAP.md.',
      END
    ].join('\n');
    const body = Buffer.concat([Buffer.from(header), src]);
    const dest = path.join(root, f.dest);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
    out.files.push({ path: f.dest, repo: repo.slug, sourcePath: f.src, commit, sourceSha256: sha(src), ...(f.lines ? { sourceLines: f.lines, fullSourceSha256: sha(whole) } : {}), vendoredSha256: sha(body), bytes: body.length, why: f.why });
  }
  fs.writeFileSync(path.join(root, 'vendor', 'PROVENANCE.json'), JSON.stringify(out, null, 2) + '\n');
  console.log('vendored ' + out.files.length + ' file(s)');
}
if (require.main === module) main(process.argv[2]);
module.exports = { END, FORMAT };

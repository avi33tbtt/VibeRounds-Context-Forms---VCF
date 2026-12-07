// VENDORED FILE. DO NOT EDIT BY HAND.
// Source repo: https://github.com/avi33tbtt/VibeRounds-Clinical-Analytics-App
// Source path: server.js
// Source lines: 20-36, 801-811 (a snippet; the sha256 below is of the snippet, the whole file's is in vendor/PROVENANCE.json)
// Source commit: 7533914d0cb33e2e4125653257c15aa42a1bb148
// Source sha256: 9aa44444146ce2689ccdcf7d6c7bad7a13bb80ea2d15f1d60a8a6162592c64bc
// Prototype, synthetic data only. See vendor/PROVENANCE.json and docs/REUSE-MAP.md.
// ---- end of vendored header ----
const stripRef = (r) => (typeof r === 'string' && r) ? r.replace(/^urn:uuid:/, '').replace(/^Patient\//, '') : null;
const cleanStr = (v) => (v === undefined || v === null) ? null : String(v).replace(/\u0000/g, '');
const safeDate = (v) => {
  if (!v) return null;
  const m = String(v).match(/^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/);
  if (!m) return null;
  const mm = m[2] || '01', dd = m[3] || '01';
  return (+mm >= 1 && +mm <= 12 && +dd >= 1 && +dd <= 31) ? `${m[1]}-${mm}-${dd}` : null;
};
const safeTs = (v) => {
  if (!v) return null;
  const d = safeDate(v); if (!d) return null;
  const t = String(v).match(/T(\d{2}:\d{2}(?::\d{2})?)/);
  return t ? `${d} ${t[1]}` : d;
};
const safeNum = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const safeJson = (o) => JSON.stringify(o).replace(/\\u0000/g, '');
        case 'Observation': {
          const patientId = stripRef(resource.subject?.reference) || stripRef(resource.patient?.reference) || 'unknown';
          const code = resource.code?.coding?.[0]?.code || null;
          const codeSystem = resource.code?.coding?.[0]?.system || null;
          const value = safeNum(resource.valueQuantity?.value ?? resource.valueInteger ?? resource.valueString);
          const unit = resource.valueQuantity?.unit || null;
          const effectiveDate = safeTs(resource.effectiveDateTime || resource.issued);
          await emit('observation', [resourceId, resourceType, patientId, code, codeSystem, value, unit, effectiveDate, jsonContent, importBatchId]);
          importedCounts.observations++;
          break;
        }

// VENDORED FILE. DO NOT EDIT BY HAND.
// Source repo: https://github.com/avi33tbtt/VibeRounds-Case-Based-Clinical-Analytics-App
// Source path: import-core.js
// Source commit: 07b64c65fbf597dc3c169c7aac3f61d0ca391e3e
// Source sha256: f57c470f33124ae2f13fcce11c42cc389d4815a81d024fe7309c2a4e23b6eca8
// Prototype, synthetic data only. See vendor/PROVENANCE.json and docs/REUSE-MAP.md.
// ---- end of vendored header ----
// Import helpers (IMPROVE_PLAN T02 to T05): pure parsing, used by the page and by tests with require(). No network, no storage.
(function (root) {
'use strict';

// ---- T02: JSON and NDJSON --------------------------------------------------------------------------------------------
const CSV_TYPES = { patient: 'patients', patients: 'patients', condition: 'conditions', conditions: 'conditions', observation: 'observations', observations: 'observations',
  medication: 'medications', medications: 'medications', encounter: 'encounters', encounters: 'encounters', procedure: 'procedures', procedures: 'procedures',
  allergy: 'allergies', allergies: 'allergies', immunization: 'immunizations', immunizations: 'immunizations', organization: 'organizations', organizations: 'organizations' };

// File name -> { kind: 'json' | 'ndjson' | 'csv' | null, csvType: name of the Synthea table or null }
function detectKind(name) {
  const base = String(name || '').split(/[\\/]/).pop().toLowerCase(), m = base.match(/\.(json|ndjson|jsonl|csv)$/);
  if (!m || base.startsWith('.')) return { kind: null, csvType: null };
  if (m[1] !== 'csv') return { kind: m[1] === 'json' ? 'json' : 'ndjson', csvType: null };
  const word = base.slice(0, -4).split(/[ _.-]+/).pop();   // "patients.csv", "synthea_patients.csv"
  return { kind: 'csv', csvType: Object.prototype.hasOwnProperty.call(CSV_TYPES, word) ? CSV_TYPES[word] : null };
}

// A Bundle, an array, one resource, or NDJSON -> { bundle, count }, or a readable error (same messages as parseFhirText).
function parseJsonText(text, name) {
  const body = String(text || '').replace(/^﻿/, '').trim();
  if (!body) throw new Error('The file is empty.');
  if (!/\.(ndjson|jsonl)$/i.test(name || '')) {
    try { const j = JSON.parse(body); return { bundle: j, count: Array.isArray(j) ? j.length : (j && Array.isArray(j.entry)) ? j.entry.length : 1 }; }
    catch (e) { if (!body.includes('\n')) throw new Error('Not valid JSON: ' + e.message); }
  }
  const out = [], lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (!ln) continue;
    let r; try { r = JSON.parse(ln); } catch (e) { throw new Error(`Line ${i + 1} is not valid JSON.`); }
    if (!r || typeof r !== 'object' || !r.resourceType) throw new Error(`Line ${i + 1} is not a FHIR resource.`);
    out.push(r);
  }
  if (!out.length) throw new Error('No resources found in the file.');
  return { bundle: out, count: out.length };
}

// Any accepted shape -> [{ resource }], keeping only entries whose resource has a resourceType.
function toEntries(bundle) {
  let list;
  if (Array.isArray(bundle)) list = bundle.map(r => (r && r.resource ? r : { resource: r }));
  else if (bundle && bundle.resourceType === 'Bundle') list = Array.isArray(bundle.entry) ? bundle.entry : [];
  else list = [{ resource: bundle }];
  return list.filter(e => e && e.resource && typeof e.resource.resourceType === 'string' && e.resource.resourceType);
}

const refId = r => (typeof r === 'string' ? r.replace(/^urn:uuid:/, '').replace(/^Patient\//, '') : '');

// Adds entries to a running summary: { total, types: {type: n}, patients: Set of patient ids seen as records or references }.
function summarize(entries, acc) {
  const a = acc || { total: 0, types: Object.create(null), patients: new Set() };
  for (const { resource: r } of entries) {
    a.total++;
    a.types[r.resourceType] = (a.types[r.resourceType] || 0) + 1;
    const id = r.resourceType === 'Patient' ? refId(r.id) : refId((r.subject && r.subject.reference) || (r.patient && r.patient.reference));
    if (id && !id.includes('/')) a.patients.add(id);
  }
  return a;
}

// ---- T03: streaming --------------------------------------------------------------------------------------------------
function aborted() { const e = new Error('Cancelled.'); e.name = 'AbortError'; return e; }

// Reads a File or Blob piece by piece as UTF-8 text. The decoder keeps split characters together and drops a leading BOM.
async function readText(file, onText, onProgress, signal) {
  const reader = file.stream().getReader(), dec = new TextDecoder('utf-8');
  let bytes = 0, done = false;
  try {
    while (!done) {
      if (signal && signal.aborted) throw aborted();
      const part = await reader.read();
      done = part.done;
      if (!done) bytes += part.value.length;
      await onText(done ? dec.decode() : dec.decode(part.value, { stream: true }), done);
      if (!done && onProgress) onProgress(bytes, file.size);
    }
  } finally { if (!done) await Promise.resolve(reader.cancel()).catch(() => {}); }
}

// Collects items and hands them to onBatch in groups of `size`.
function batcher(onBatch, size, signal) {
  let buf = [];
  const flush = async () => {
    if (!buf.length) return;
    if (signal && signal.aborted) throw aborted();
    const out = buf; buf = [];
    await onBatch(out);
  };
  return { flush, add(x) { buf.push(x); return buf.length >= size ? flush() : null; } };
}

// NDJSON of any size. Bad lines are counted (first 5 kept with their line numbers) and do not stop the file.
async function streamLines(file, onBatch, size = 5000, onProgress, signal) {
  const stats = { lines: 0, count: 0, bad: 0, badLines: [] }, b = batcher(onBatch, size, signal);
  let carry = [];
  const take = async raw => {
    stats.lines++;
    const line = raw.trim();
    if (!line) return;
    let r = null, why = 'not a FHIR resource';
    try { r = JSON.parse(line); } catch (e) { why = 'not valid JSON'; }
    if (!r || typeof r !== 'object' || !r.resourceType) { stats.bad++; if (stats.badLines.length < 5) stats.badLines.push({ line: stats.lines, message: why }); return; }
    stats.count++;
    await b.add(r);
  };
  await readText(file, async (text, end) => {
    let start = 0, nl;
    while ((nl = text.indexOf('\n', start)) !== -1) {
      carry.push(text.slice(start, nl));
      const line = carry.join(''); carry = []; start = nl + 1;
      await take(line);
    }
    carry.push(text.slice(start));
    if (end && carry.join('')) await take(carry.join(''));
  }, onProgress, signal);
  await b.flush();
  return stats;
}

// ---- T04: quote-aware CSV --------------------------------------------------------------------------------------------
const MAX_FIELD = 10 * 1024 * 1024;

// Feed text in any pieces; rows come out as arrays of strings. Quoted commas, quotes ("") and newlines are kept.
function csvParser() {
  let row = [], field = '', quoted = false, closing = false;
  const rows = [];
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => { endField(); if (row.length > 1 || row[0] !== '') rows.push(row); row = []; };
  const add = s => { field += s; if (field.length > MAX_FIELD) throw new Error('A CSV value is longer than 10 MB: is a closing quote missing?'); };
  return {
    push(text) {
      let from = 0;
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (closing) {                        // the previous character was a quote inside a quoted value
          closing = false;
          if (c === '"') { from = i; continue; }   // "" is one quote
          quoted = false; from = i;
        }
        if (quoted) { if (c === '"') { add(text.slice(from, i)); closing = true; from = i + 1; } continue; }
        if (c === ',' || c === '\n' || c === '\r') { add(text.slice(from, i)); from = i + 1; if (c === ',') endField(); else if (c === '\n') endRow(); }
        else if (c === '"' && field === '' && from === i) { quoted = true; from = i + 1; }
      }
      add(text.slice(from));
      return rows.splice(0);
    },
    end() {
      if (quoted && !closing) throw new Error('The CSV file ends inside a quoted value.');
      quoted = closing = false;
      if (field !== '' || row.length) endRow();
      return rows.splice(0);
    }
  };
}

// 53-bit string hash (cyrb53); two seeds give an id that stays the same when the same row is imported again.
function hash(s, seed) {
  let a = 0xdeadbeef ^ seed, b = 0x41c6ce57 ^ seed;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(16).padStart(14, '0');
}
const rowId = (type, f) => { const s = JSON.stringify(Object.keys(f).filter(k => f[k] !== '').sort().map(k => [k, f[k]])); return `csv-${type}-${hash(s, 1)}${hash(s, 2)}`; };

const SNOMED = 'http://snomed.info/sct', LOINC = 'http://loinc.org', RXNORM = 'http://www.nlm.nih.gov/research/umls/rxnorm';
const concept = (system, f) => {
  const c = {};
  if (f.CODE) c.coding = [{ system, code: f.CODE, display: f.DESCRIPTION || undefined }];
  if (f.DESCRIPTION) c.text = f.DESCRIPTION;
  return c;
};
const ref = (type, id) => (id ? { reference: `${type}/${id}` } : undefined);
const address = f => {
  const a = { line: f.ADDRESS ? [f.ADDRESS] : undefined, city: f.CITY || undefined, state: f.STATE || undefined, postalCode: f.ZIP || undefined };
  return Object.values(a).some(Boolean) ? [a] : undefined;
};
const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

// One table per Synthea file: required columns and the row -> resource mapping. `f` has upper-case column names.
const CSV_MAP = {
  patients: { need: ['ID'], make: f => ({ resourceType: 'Patient', id: f.ID,
    name: f.FIRST || f.LAST ? [{ family: f.LAST || undefined, given: f.FIRST ? [f.FIRST] : undefined }] : undefined,
    gender: { M: 'male', F: 'female' }[f.GENDER] || 'unknown', birthDate: f.BIRTHDATE || undefined, deceasedDateTime: f.DEATHDATE || undefined, address: address(f) }) },
  conditions: { need: ['PATIENT', 'CODE'], make: f => ({ resourceType: 'Condition', clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: f.STOP ? 'resolved' : 'active' }] },
    code: concept(SNOMED, f), subject: ref('Patient', f.PATIENT), encounter: ref('Encounter', f.ENCOUNTER), onsetDateTime: f.START || undefined, abatementDateTime: f.STOP || undefined }) },
  observations: { need: ['PATIENT', 'CODE'], make: f => {
    const r = { resourceType: 'Observation', status: 'final', code: concept(LOINC, f), subject: ref('Patient', f.PATIENT), encounter: ref('Encounter', f.ENCOUNTER), effectiveDateTime: f.DATE || undefined };
    if (f.CATEGORY) r.category = [{ text: f.CATEGORY }];
    const v = f.VALUE || '', n = Number(v);
    if (f.TYPE !== 'text' && NUMBER.test(v) && Number.isFinite(n)) r.valueQuantity = { value: n, unit: f.UNITS || undefined };
    else if (v) r.valueString = v;
    return r;
  } },
  medications: { need: ['PATIENT', 'CODE'], make: f => ({ resourceType: 'MedicationStatement', status: f.STOP ? 'completed' : 'active', medicationCodeableConcept: concept(RXNORM, f),
    subject: ref('Patient', f.PATIENT), context: ref('Encounter', f.ENCOUNTER), effectiveDateTime: f.START || undefined, note: f.STOP ? [{ text: 'Stop date: ' + f.STOP }] : undefined }) }
};

// T05: the remaining Synthea tables. Encounter classes are mapped to the codes the analytics count (AMB, EMER, IMP).
const CLASSES = { ambulatory: 'AMB', outpatient: 'AMB', wellness: 'AMB', urgentcare: 'AMB', emergency: 'EMER', inpatient: 'IMP' };
Object.assign(CSV_MAP, {
  encounters: { need: ['PATIENT'], make: f => {
    const cls = (f.ENCOUNTERCLASS || '').toLowerCase(), code = Object.prototype.hasOwnProperty.call(CLASSES, cls) ? CLASSES[cls] : f.ENCOUNTERCLASS;
    const type = concept(SNOMED, f);
    return { resourceType: 'Encounter', status: f.STOP ? 'finished' : 'unknown', class: code ? { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code, display: f.ENCOUNTERCLASS } : undefined,
      type: f.CODE || f.DESCRIPTION ? [type] : undefined, subject: ref('Patient', f.PATIENT), serviceProvider: ref('Organization', f.ORGANIZATION), period: { start: f.START || undefined, end: f.STOP || undefined } };
  } },
  procedures: { need: ['PATIENT', 'CODE'], make: f => {
    const r = { resourceType: 'Procedure', status: 'completed', code: concept(SNOMED, f), subject: ref('Patient', f.PATIENT), encounter: ref('Encounter', f.ENCOUNTER) };
    if (f.STOP) r.performedPeriod = { start: f.START || f.DATE || undefined, end: f.STOP };
    else r.performedDateTime = f.DATE || f.START || undefined;
    return r;
  } },
  allergies: { need: ['PATIENT', 'CODE'], make: f => {
    const sev = (f.SEVERITY1 || '').toLowerCase();
    return { resourceType: 'AllergyIntolerance', clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: f.STOP ? 'inactive' : 'active' }] },
      code: concept(/rxnorm/i.test(f.SYSTEM || '') ? RXNORM : SNOMED, f), patient: ref('Patient', f.PATIENT), recordedDate: f.START || undefined,
      reaction: f.DESCRIPTION1 || f.REACTION1 ? [{ manifestation: [{ coding: [{ system: SNOMED, code: f.REACTION1 || undefined, display: f.DESCRIPTION1 || undefined }] }],
        severity: ['mild', 'moderate', 'severe'].includes(sev) ? sev : undefined }] : undefined };
  } },
  immunizations: { need: ['PATIENT', 'CODE'], make: f => ({ resourceType: 'Immunization', status: 'completed', vaccineCode: concept('http://hl7.org/fhir/sid/cvx', f),
    patient: ref('Patient', f.PATIENT), encounter: ref('Encounter', f.ENCOUNTER), occurrenceDateTime: f.DATE || undefined }) },
  organizations: { need: ['ID'], make: f => ({ resourceType: 'Organization', id: f.ID, name: f.NAME || undefined, address: address(f), telecom: f.PHONE ? [{ system: 'phone', value: f.PHONE }] : undefined }) }
});

// Synthea CSV of any size. Returns { imported, reason?, rows, count, bad, badRows }. A file that cannot be mapped is reported, never silently dropped.
async function streamCsvResources(file, onBatch, size = 5000, onProgress, signal) {
  const type = detectKind(file.name).csvType, stats = { imported: false, rows: 0, count: 0, bad: 0, badRows: [] };
  if (!type) return Object.assign(stats, { reason: 'not imported: unknown CSV file name' });
  const map = CSV_MAP[type], parser = csvParser(), b = batcher(onBatch, size, signal);
  let header = null;
  const take = async cells => {
    if (!header) {
      header = cells.map(h => h.trim().toUpperCase());
      const missing = map.need.filter(k => !header.includes(k));
      if (missing.length) throw new Error(`Missing column(s): ${missing.join(', ')}.`);
      return;
    }
    stats.rows++;
    const f = Object.create(null);
    header.forEach((h, i) => { f[h] = (cells[i] || '').trim(); });
    const why = cells.length !== header.length ? `${cells.length} values for ${header.length} columns` : map.need.filter(k => !f[k]).map(k => 'empty ' + k)[0];
    if (why) { stats.bad++; if (stats.badRows.length < 5) stats.badRows.push({ row: stats.rows, message: why }); return; }
    const r = map.make(f);
    if (!r.id) r.id = rowId(type, f);
    stats.count++;
    await b.add(r);
  };
  await readText(file, async (text, end) => {
    for (const cells of parser.push(text)) await take(cells);
    if (end) for (const cells of parser.end()) await take(cells);
  }, onProgress, signal);
  await b.flush();
  stats.imported = true;
  return stats;
}

// Reads one chosen file of any accepted kind and hands out [{ resource }] groups. Returns { problems: [text] }.
async function readResources(file, onEntries, signal, onProgress) {
  const { kind } = detectKind(file.name), problems = [];
  let count = 0;
  const give = async list => { count += list.length; await onEntries(list); };
  if (kind === 'ndjson') {
    const s = await streamLines(file, r => give(toEntries(r)), 5000, onProgress, signal);
    if (s.bad) problems.push(`${s.bad} bad line(s) skipped: ${s.badLines.map(x => `line ${x.line} ${x.message}`).join('; ')}`);
  } else if (kind === 'csv') {
    const s = await streamCsvResources(file, r => give(toEntries(r)), 5000, onProgress, signal);
    if (!s.imported) return { problems: [s.reason] };
    if (s.bad) problems.push(`${s.bad} bad row(s) skipped: ${s.badRows.map(x => `row ${x.row} ${x.message}`).join('; ')}`);
  } else {
    const list = toEntries(parseJsonText(await file.text(), file.name).bundle);
    if (list.length) await give(list);
  }
  if (!count) throw new Error('No resources found in the file.');
  return { problems };
}

// ---- T06: chunked sender ---------------------------------------------------------------------------------------------
const byteLength = s => new TextEncoder().encode(s).length;
// Errors that would repeat for every chunk: stop at once.
const isFatal = e => [401, 403, 429, 503].includes(e.status) || (e.data && e.data.code === 'ATTESTATION_REQUIRED') || /^Not signed in|batchId/.test(e.message || '');

// source: [{ name, entries }] or [{ name, read: async onEntries => ({ problems }) }]. post(entries, file) sends one request; `file` is the source item, so the caller can name where the records came from (D05).
// Optional only: a Set of chunk offsets; other chunks of that file are read but not sent (retry of failed chunks).
async function sendInChunks(source, { post, size = 5000, maxBytes = 8 * 1024 * 1024, signal, onProgress } = {}) {
  const out = { imported: {}, skippedSamples: [], failed: [], problems: [], sent: 0, chunks: 0, stopped: null, cancelled: false, batchSuffix: null, message: null };
  const halt = new Error('halt');
  for (let i = 0; i < source.length; i++) {
    const f = source[i];
    let offset = 0;
    const send = async chunk => {
      if (f.only && !f.only.has(offset)) { offset += chunk.length; return; }
      if (signal && signal.aborted) throw aborted();
      let reply = null;
      for (let attempt = 1; !reply; attempt++) {
        try { reply = (await post(chunk, f)) || {}; }
        catch (e) {
          if (isFatal(e)) { out.stopped = e.message; throw halt; }
          if (!e.status && attempt === 1) continue;   // a network error: once more
          out.failed.push({ file: f.name, index: i, offset, count: chunk.length, message: e.message });
          break;
        }
      }
      offset += chunk.length;
      if (reply) {
        out.chunks++; out.sent += chunk.length;
        for (const [k, n] of Object.entries(reply.imported || {})) if (typeof n === 'number') out.imported[k] = (out.imported[k] || 0) + n;
        for (const s of reply.skippedSamples || []) if (out.skippedSamples.length < 20) out.skippedSamples.push(s);
        out.batchSuffix = reply.batchSuffix || out.batchSuffix; out.message = reply.message || out.message;
      }
      if (onProgress) onProgress({ file: i + 1, files: source.length, name: f.name, sent: out.sent });
    };
    const onEntries = async entries => {
      const isPatient = e => e.resource.resourceType === 'Patient';
      let chunk = [], bytes = 0;
      for (const e of [...entries.filter(isPatient), ...entries.filter(x => !isPatient(x))]) {
        const n = byteLength(JSON.stringify(e));
        if (chunk.length && (chunk.length >= size || bytes + n > maxBytes)) { await send(chunk); chunk = []; bytes = 0; }
        chunk.push(e); bytes += n;
      }
      if (chunk.length) await send(chunk);
    };
    try {
      if (signal && signal.aborted) throw aborted();
      if (onProgress) onProgress({ file: i + 1, files: source.length, name: f.name, sent: out.sent });
      const r = f.read ? await f.read(onEntries) : await onEntries(f.entries);
      for (const p of (r && r.problems) || []) out.problems.push({ file: f.name, message: p });
    } catch (e) {
      if (e === halt) break;
      if (e.name === 'AbortError') { out.cancelled = true; break; }
      out.failed.push({ file: f.name, index: i, offset: null, count: 0, message: e.message });
    }
  }
  return out;
}

const api = { detectKind, parseJsonText, toEntries, summarize, streamLines, csvParser, streamCsvResources, readResources, sendInChunks };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.ImportCore = api;
})(typeof window !== 'undefined' ? window : globalThis);

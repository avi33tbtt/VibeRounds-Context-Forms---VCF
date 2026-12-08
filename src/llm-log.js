#!/usr/bin/env node
'use strict';
// Append-only log of every LLM call made from the AI page (T-102, F-057): the prompt messages and the model's raw reply, one JSON line each,
// in forms/audit-llm.jsonl. The browser sends the entry to POST /authoring/llm-log (authoring only); the page uses a model answer only after it is logged.
// Append and read only: there is no edit or remove function. Not tamper-proof (anyone with file access can change the file; git history is the check).
//   append(root, { kind, model, subject, createdBy, messages, reply }, { now? }) -> the written line (seq and at added here); throws LlmLogError
//   read(root) -> [line]
// Self-test:  node src/llm-log.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');

const KINDS = ['form-draft', 'relationship-proposal'];
const ROLES = ['system', 'user', 'assistant'];
const MAX_TEXT = 20000, MAX_REPLY = 50000;
const KEY_LIKE = /sk-or-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{16,}/;
const fileOf = root => path.join(root, 'forms', 'audit-llm.jsonl');
const defaultNow = () => new Date().toISOString();

class LlmLogError extends Error { constructor(code, message) { super(message); this.name = 'LlmLogError'; this.code = code; } }

function read(root) {
  let text;
  try { text = fs.readFileSync(fileOf(root), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return text.split('\n').filter(Boolean).map((l, i) => { try { return JSON.parse(l); } catch (e) { throw new Error(`llm log line ${i + 1} is not JSON`); } });
}

const short = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

function check(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw new LlmLogError('bad-entry', 'the entry must be an object');
  const allowed = ['kind', 'model', 'subject', 'createdBy', 'messages', 'reply'];
  for (const k of Object.keys(e)) if (!allowed.includes(k)) throw new LlmLogError('unknown-field', `"${k}" is not a log field`);
  if (!KINDS.includes(e.kind)) throw new LlmLogError('bad-kind', `kind must be one of ${KINDS.join(', ')}`);
  if (!short(e.model, 100)) throw new LlmLogError('bad-model', 'model must be 1 to 100 characters');
  if (!short(e.subject, 120)) throw new LlmLogError('bad-subject', 'subject (the form or concept the call was about) must be 1 to 120 characters');
  if (!short(e.createdBy, 120)) throw new LlmLogError('bad-author', 'createdBy must name a person (1 to 120 characters)');
  if (!Array.isArray(e.messages) || e.messages.length < 1 || e.messages.length > 4 || !e.messages.every(m => m && typeof m === 'object' && !Array.isArray(m) && Object.keys(m).sort().join() === 'content,role' && ROLES.includes(m.role) && short(m.content, MAX_TEXT)))
    throw new LlmLogError('bad-messages', 'messages must be 1 to 4 {role, content} items with text');
  if (!short(e.reply, MAX_REPLY)) throw new LlmLogError('bad-reply', 'reply must be the model answer text (not empty)');
  if (KEY_LIKE.test(JSON.stringify(e))) throw new LlmLogError('looks-like-key', 'the entry looks like it contains an API key, so it was not logged');
}

function append(root, entry, { now = defaultNow } = {}) {
  check(entry);
  const line = { seq: read(root).length + 1, at: now(), kind: entry.kind, model: entry.model.trim(), subject: entry.subject.trim(), createdBy: entry.createdBy.trim(), messages: entry.messages.map(m => ({ role: m.role, content: m.content })), reply: entry.reply };
  fs.mkdirSync(path.dirname(fileOf(root)), { recursive: true });
  fs.appendFileSync(fileOf(root), JSON.stringify(line) + '\n');
  return line;
}

async function selftest() {
  const assert = require('assert');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-llmlog-'));
  const good = { kind: 'form-draft', model: 'vendor/model:free', subject: 'http://loinc.org|8310-5', createdBy: 'Tester', messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'Draft a form.' }], reply: '{"title":"T","items":[]}' };
  try {
    assert.deepStrictEqual(Object.keys(module.exports).sort(), ['LlmLogError', 'append', 'read'], 'no way to edit or remove through this module');
    assert.deepStrictEqual(read(root), []);
    const a = append(root, good, { now: () => '2026-12-08T10:00:00.000Z' });
    assert.deepStrictEqual([a.seq, a.at, a.kind, a.reply, a.messages.length], [1, '2026-12-08T10:00:00.000Z', 'form-draft', good.reply, 2]);
    const first = fs.readFileSync(fileOf(root), 'utf8');
    const b = append(root, Object.assign({}, good, { kind: 'relationship-proposal', subject: 'body-temperature' })); assert.strictEqual(b.seq, 2);
    assert.ok(fs.readFileSync(fileOf(root), 'utf8').startsWith(first), 'earlier lines are untouched');
    assert.deepStrictEqual(read(root).map(l => [l.seq, l.kind]), [[1, 'form-draft'], [2, 'relationship-proposal']]);
    // refusals log nothing
    const bad = (label, over, code) => { const before = fs.readFileSync(fileOf(root), 'utf8'); assert.throws(() => append(root, over === null ? null : Object.assign({}, good, over)), e => e instanceof LlmLogError && e.code === code, label); assert.strictEqual(fs.readFileSync(fileOf(root), 'utf8'), before, label + ': nothing written'); };
    bad('null', null, 'bad-entry'); bad('unknown field', { seq: 9 }, 'unknown-field'); bad('forged at', { at: 'then' }, 'unknown-field'); bad('kind', { kind: 'other' }, 'bad-kind');
    bad('model', { model: '' }, 'bad-model'); bad('model long', { model: 'm'.repeat(101) }, 'bad-model'); bad('subject', { subject: ' ' }, 'bad-subject'); bad('author', { createdBy: '' }, 'bad-author'); bad('author not text', { createdBy: 5 }, 'bad-author');
    bad('no messages', { messages: [] }, 'bad-messages'); bad('five messages', { messages: Array(5).fill({ role: 'user', content: 'x' }) }, 'bad-messages'); bad('bad role', { messages: [{ role: 'tool', content: 'x' }] }, 'bad-messages');
    bad('extra message key', { messages: [{ role: 'user', content: 'x', name: 'n' }] }, 'bad-messages'); bad('empty content', { messages: [{ role: 'user', content: '' }] }, 'bad-messages'); bad('huge content', { messages: [{ role: 'user', content: 'x'.repeat(20001) }] }, 'bad-messages');
    bad('empty reply', { reply: '' }, 'bad-reply'); bad('reply not text', { reply: {} }, 'bad-reply'); bad('huge reply', { reply: 'x'.repeat(50001) }, 'bad-reply');
    bad('key in reply', { reply: 'my key is sk-or-v1-abcdef1234567890' }, 'looks-like-key'); bad('bearer in prompt', { messages: [{ role: 'user', content: 'Authorization: Bearer abcdefghijklmnopqrstuvwx' }] }, 'looks-like-key');
    assert.strictEqual(read(root).length, 2);
    // the route (real server, authoring on): one line per call, authoring off = 404 and nothing written
    const { start } = require('./server/app');
    const call = (srv, body, headers) => fetch(`http://127.0.0.1:${srv.address().port}/authoring/llm-log`, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: typeof body === 'string' ? body : JSON.stringify(body) });
    const on = await start({ root, port: 0, allowAuthoring: true }), off = await start({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'vcf-llmlog-off-')), port: 0 });
    try {
      let r = await call(on, good); assert.strictEqual(r.status, 201); const j = await r.json(); assert.deepStrictEqual([j.logged, j.seq], ['forms/audit-llm.jsonl', 3]); assert.strictEqual(read(root).length, 3);
      r = await call(on, Object.assign({}, good, { kind: 'x' })); assert.strictEqual(r.status, 422); assert.strictEqual((await r.json()).error.code, 'bad-kind');
      r = await call(on, Object.assign({}, good, { reply: 'sk-or-v1-abcdef1234567890' })); assert.strictEqual(r.status, 422);
      r = await call(on, '{'); assert.strictEqual(r.status, 400);
      r = await call(on, good, { Origin: 'http://evil.example' }); assert.strictEqual(r.status, 403);
      r = await fetch(`http://127.0.0.1:${on.address().port}/authoring/llm-log`); assert.strictEqual(r.status, 405); assert.strictEqual(r.headers.get('allow'), 'POST'); await r.text();
      assert.strictEqual(read(root).length, 3, 'refused calls log nothing');
      r = await call(off, good); assert.strictEqual(r.status, 404, 'authoring off: a plain 404'); await r.text();
    } finally { for (const s of [on, off]) { s.close(); s.closeAllConnections(); } }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log('llm-log selftest OK');
}

module.exports = { append, read, LlmLogError };
if (require.main === module) {
  if (process.argv.includes('--selftest')) selftest().catch(e => { console.error(e); process.exit(1); });
  else console.log('usage: node src/llm-log.js --selftest');
}

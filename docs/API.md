# VCF HTTP API (T-070)

> **PROTOTYPE. Synthetic data only. Not for clinical use. No patient data, ever.**
> The API is **read-only toward the EMR** (F-008): it returns suggestions and files; it never writes to an EMR.

```
node src/server/app.js [--port 8080] [--host 127.0.0.1] [--root DIR] [--demo] [--allow-authoring]
```

| Flag | Meaning |
| --- | --- |
| `--port N` | Port, 0-65535 (default 8080; 0 lets the OS choose). |
| `--host H` | Interface (default `127.0.0.1`). Another interface is allowed for the read routes only. |
| `--root DIR` | Repo root holding `forms/`, `released/`, `slices/` (default: this repo). |
| `--demo` | Also load draft forms and draft/proposed relationships. Every suggestion that depends on one is labelled `DEMO (relationship not reviewed): ` (F-004). Off by default. |
| `--allow-authoring` | Adds the authoring routes below. Needs a loopback `--host`. Off by default. |

Files are read on every request: a new release or draft appears without a restart. Every response carries `X-VCF-Notice` and `Cache-Control: no-store`. No CORS headers are sent.

## Read routes

| Route | Returns |
| --- | --- |
| `GET /` | 302 to `/ui/home.html` (links to every screen). |
| `GET /health` | `{ status: "ok" \| "degraded", mode: { demo, authoring }, counts, problems, ... }`. `degraded` means a stored file failed verification (checksum, contract, stray file). Always HTTP 200. |
| `GET /forms` | `{ demo, forms: [{ id, version, status, demo, title, contextConcepts, versions }], unavailable }`. One entry per form id: the highest **released** version (a draft only if none is released and `--demo` is on). `unavailable` lists files that failed verification; they are never served. |
| `GET /forms/:id/questionnaire[?version=N]` | The SDC Questionnaire (`application/fhir+json`). Headers `X-VCF-Status` (`released` or `draft (demo)`) and `X-VCF-Form-Version`. 404 if there is no usable form or version, 400 for a bad id or version. |
| `GET /relationships` | `{ demo, relationships: [{ reviewState, demo, relationship }], unavailable }`. Only the latest version of each id that is verified and `reviewed`. Retired, proposed and draft relationships are not listed (drafts and proposed appear only with `--demo`, marked `demo: true`). |
| `POST /suggest[?asOf=YYYY-MM-DD][&patientId=ID]` | Body: a FHIR R4 Bundle, `Content-Type: application/json` or `application/fhir+json`, at most 1,000,000 bytes. Returns the T-062 result: `{ status, reason?, asOf, demo, suggestions, pathways, suppressed, gaps, skipped }`. `pathways` (S5.13c3) is a separate list of pathway recommendations, always present (empty when none): `[{ pathwayId, pathwayVersion, pathwayName, relationshipId, matched, missing, reviewState, demo, text, reason?, steps }]` (S12.09b: `reason` is the relation's own rationale; `steps` is `[{ id, label, dueWithinHours?, code? }]` (S12.10d1: `code` is `{ system, code, display? }`, SNOMED CT or LOINC only; an install with any other is refused) read from the pathway file pinned at install, or `null` when not known; text only, VCF does not run the steps) (schema `docs/schemas/pathway-recommendation.schema.json`). An entry is never a form: it names a Marketplace pathway, which VCF does not serve. It appears only when an admin has activated an element or group to pathway relation, the patient has an active condition or complaint that triggers it and its `when` holds; a draft relation only with `--demo` (text starts with the DEMO label). `asOf` defaults to today's UTC date (the only place the clock is read). |
| `POST /prefill?formId=ID[&version=N][&asOf=YYYY-MM-DD][&patientId=ID]` | Body: a FHIR R4 Bundle (same rules and size limit as `/suggest`). Returns `{ demo, form: { id, version, status }, asOf, patientId, status, reason?, questionnaire, prefilled, leftEmpty, raw, response }` (`questionnaire` is only the canonical string `url|version`, not the resource: fetch the Questionnaire with `GET /forms/:id/questionnaire?version=N`, as the Fill page does): the T-071 result for the chosen form (latest usable version unless `version` is given; a draft form only with `--demo`, shown as `draft (demo)`). Every prefilled item carries `source.date` and `source.ageDays`; `response` is always `in-progress`. `formId` is required (400 `missing-form`), unknown form/version 404, bad id/version 400. The form is checked before the body is read. `asOf` and `authored` come from the clock only here, at the edge. `patientId` is the id of the one patient the answer was built for, or `null` when none could be chosen (added in T-073b so the Fill page can name the subject for `/extract`, F-044). Writes nothing (F-035). |
| `GET /authoring/concepts?q=TEXT[&system=URI]` | Only with `--allow-authoring`. `{ concepts }` from the demo terminology; unknown system 400. |
| `POST /authoring/build` | Only with `--allow-authoring`. Body: a form builder spec. `{ form }` (a checked draft), or 422 with `errors`. Writes nothing. |
| `POST /extract?formId=ID[&version=N][&subject=Patient/ID]` | Body: a **completed** QuestionnaireResponse (same JSON-type and size guards as `/prefill`). Returns `{ demo, form: { id, version, status }, status, observations, skipped, bundle }`: the `src/runtime/extract.js` result (see `docs/EXTRACT.md`), `bundle` being a collection Bundle of Observations; `status` is `ok` or `nothing-to-extract` (200, no `bundle` in the latter). A refusal is **422** `{ error: { code, message, demo, form, errors? } }` with the runtime's code (`no-subject`, `subject-mismatch`, `not-final`, `wrong-form`, `bad-response`, `unsupported-form`). `formId` required (400 `missing-form`), unknown form/version 404, bad id/version 400, a `subject` that is not `Patient/<id>` 400 `bad-option`; the form is checked before the body is read. `subject` is used only when the response has none. Writes nothing (F-044). |
| `POST /Questionnaire/ID/$populate[?version=N]` | SDC `$populate` (S20.04a). Body: FHIR **Parameters** with `bundle` (resource: the patient's FHIR Bundle, required), `subject` (valueReference `Patient/<id>`, optional) and `asOf` (valueDate, optional; default today at the edge). Returns Parameters: `response` (a QuestionnaireResponse, always `in-progress`, empty when nothing is known) and `issues` (an OperationOutcome, one information issue per item left empty, with the reason). The same rules as `/prefill` (simple same-code prefill, no CQL, no unit conversion). Unknown, duplicate or missing parameter 400 `bad-parameters`; unknown form 404; bad id 400. Same token rule as `/prefill`. Writes nothing. Reading the patient from a FHIR server comes in S20.04b. **Reading the patient from a FHIR server (S20.04b):** instead of `bundle`, give `subject` (`Patient/<id>`, required then), `fhirServer` (`valueUri`) and optionally `fhirAuthorization` (`valueString`, a bearer token sent only to that server). The server must be exactly one of `VCF_FHIR_SERVERS` (https, or http on loopback; none by default); VCF reads `Patient/<id>`, `Condition`, `Observation` and `QuestionnaireResponse` of that patient (same reader, limits and next-page rule as the CDS Hooks prefetch, S19.06), and nothing is stored. `bundle` together with `fhirServer` is 400 `bad-parameters`; an unlisted server, no configured server, or a read that fails is 412 `fhir-server`. |
| `POST /Questionnaire/ID/$extract[?version=N]` | SDC `$extract` (S20.04a). Body: FHIR **Parameters** with `questionnaire-response` (resource, a completed one, required) and `subject` (valueReference `Patient/<id>`, optional). Returns Parameters: `return` (a collection Bundle of Observations, the same as `/extract`) and `issues` (one information issue per item skipped). A refusal is **422** with an OperationOutcome whose first issue has the runtime's code in `diagnostics` (`not-final`, `no-subject`, `wrong-form`, ...). Same token rule as `/extract`. Writes nothing unless asked (next). **Transaction and writing (S20.04c):** `transaction` (`valueBoolean`) makes `return` a **transaction** Bundle (`entry.request` = `PUT Observation/<id>`, the same deterministic ids, so writing it twice changes nothing). `fhirServer` (`valueUri`) and optionally `fhirAuthorization` (`valueString`, a bearer token sent only to that server) also write that Bundle (POST to the server base) and add the server's transaction-response as `written`. Nothing is written unless `fhirServer` is given. The server must be exactly one of `VCF_FHIR_SERVERS` (https, or http on loopback; none by default); an unlisted server, no configured server, or a failed write (the server answers a transaction all or nothing) is 412 `fhir-server`. `fhirAuthorization` without `fhirServer`, `transaction` false with `fhirServer`, or a non-boolean/non-uri value is 400 `bad-parameters`. A refused response (422) or `nothing-to-extract` is never written. |

| `GET /ui/<name>` | The Fill page files, from a **fixed allowlist**: `fill.html`, `renderer.js`, `fill.js` (T-072c, F-036), plus the builder and AI pages (`builder.*`, `llm.html`, `llm.js`). **`llm.html` alone** is served with `connect-src 'self' https://openrouter.ai` (T-100a, F-010: the browser calls OpenRouter directly; the server has no LLM code and never sees the key); every other file keeps the policy below. Served from the repo's `ui/` folder with the right type (`text/html` or `text/javascript`, UTF-8), `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'` (the page may talk only to the server it came from). The request name is looked up in the allowlist, never joined onto a path: every other name (`preview.html`, `../x`, encoded `..%2f`, a directory, a different case) is a plain 404 with the same body as any unknown route; there is no directory listing. `GET` only (405 with `Allow: GET` for anything else). An allowlisted name whose file does not exist is a 404. `fill.html` and a placeholder `fill.js` exist since T-072d1 (the wiring arrives in d4/d5). The Host-header guard applies. |

`POST /suggest` answers 200 with `status: "insufficient-context"` (and no suggestions) when the body is JSON but not a usable Bundle, or `patientId` is not in it. It answers 400 for bad JSON, a non-object body or a bad `asOf`/`patientId`, 415 for another content type, 413 for a body over the limit.

```
curl -s -X POST -H 'Content-Type: application/json' \
  --data @fixtures/bundles/fever-no-temperature.json \
  'http://127.0.0.1:8080/suggest?asOf=2026-12-07'
```

## CDS Hooks (T-074, F-053)

| Route | Returns |
| --- | --- |
| `GET /cds-services` | Two services, `vcf-form-suggestions` (hook `patient-view`) and `vcf-form-suggestions-encounter-start` (hook `encounter-start`), each with prefetch templates `patient`, `conditions`, `observations`, `responses`. |
| `POST /cds-services/vcf-form-suggestions` | Body: a patient-view request. `{ cards }`: one `info` card per suggestion, with two links (the Fill page and the Questionnaire JSON). No suggestion or "insufficient context" gives an empty card list. Each card also has `extension["com.viberounds.recommendation"]` for a client that is a program (S20.05a): `kind` (`form`), `formId`, `formVersion`, `relationshipId`, `relationshipVersion`, `reviewState`, `demo`, `evidence` (`type`, `ref`). An activated pathway relation adds one more card (S20.05c, after the form cards) with `kind` `pathway`, `pathwayId`, `pathwayVersion`, `pathwayName`, `relationshipId`, `reviewState`, `demo`, `reason` (when known) and `steps` (or `null`); it has no links and no actions. Every card's data also has `text`, `matched` and `missing`. The answer itself has `extension["com.viberounds.recommendation"]` (S20.05e1): `status` (`ok` or `insufficient-context`), `reason` (when insufficient), `asOf`, `demo`, `gaps`, `suppressed`, `skipped`. Read `status` before reading an empty card list. A request may name the date to judge by in `extension["com.viberounds.recommendation"].asOf` (S20.05e3a; a real `YYYY-MM-DD`, else 400 `bad-as-of`); without it VCF uses today's UTC date. |
| `POST /cds-services/vcf-form-suggestions-encounter-start` | The same for an encounter-start request: `context.encounterId` (a FHIR id) is also required; same prefetch, same cards. Each service accepts only its own hook. |

400 for a wrong hook, a bad context or a `prefetch.patient` that is not the patient in context; **412** when `conditions`, `observations` or `responses` is missing, `null`, not a Bundle or only one page. Errors use the API's `{ error }` shape.

Limits: cards never carry suggestions or actions. `fhirServer` and `fhirAuthorization` are used only for a server listed in `VCF_FHIR_SERVERS` (S19.06; comma list of base URLs, none by default): missing or `null` prefetch keys are then read from it; a failed read or an unlisted server is **412** `fhir-server`. A server must answer all four searches, `QuestionnaireResponse` included. The caller is not authenticated (no JWT check). No CORS headers, so a browser-based EHR or sandbox cannot call it directly. Links are `http://` plus the request's Host, so a TLS proxy needs its own handling. The Fill page link does not preselect the patient or form: the user picks the record file there. Sample request: `fixtures/cds/fever-patient-view.json`.

## Authoring routes (only with `--allow-authoring`; otherwise a plain 404)

| Route | Effect |
| --- | --- |
| `PUT /authoring/forms/:id` | Body: a `vcf/form/1` with `status: "draft"` and the same `id`. Saved to `forms/drafts/<id>.json` (`saveDraft`: validated; a version that is already released is a 409 and is never touched). |
| `POST /authoring/llm-log` | Body: `{ kind, model, subject, createdBy, messages[], reply }` (`kind` is `form-draft` or `relationship-proposal`). Appends one line to `forms/audit-llm.jsonl` (`src/llm-log.js`, append only). Refused (422): unknown field, bad kind, empty or oversized text, or anything that looks like an API key. 201 `{ logged, seq }`. The AI page calls it for every model call and uses no answer that was not logged (F-057). |

There is **no route that reviews, promotes, publishes, retires or releases** anything (F-033). A proposed relationship cannot fire unless `--demo` is on.

## Guards

- **Loopback only for authoring.** `--allow-authoring` refuses a non-loopback `--host`.
- **Host header.** On a loopback host, a request whose `Host` is not `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` gets 403 `bad-host` (DNS rebinding).
- **Origin.** An authoring request with an `Origin` header must be the server's own origin, else 403 `bad-origin`.
- **Content type.** Bodies must be JSON; a plain HTML form post is a 415.
- **Errors** are `{ "error": { "code", "message" } }`. An unexpected failure is a plain 500 with no detail; the detail goes to the server log.

## Sign-in and host names on a public deployment (S12.14b)
Both are off unless set in the environment (nothing changes for a loopback start).
- `VCF_API_TOKEN` (16 to 200 printable characters, no spaces): `POST /suggest`, `/prefill`, `/extract`, `GET /forms/:id/questionnaire` and `/cds-services*` then need `Authorization: Bearer <token>`. Without it or with a wrong one: `401 { error: { code: "unauthorized" } }` with `WWW-Authenticate: Bearer`. The token is compared in constant time and never echoed. `/health`, `/forms`, `/relationships` and `/ui/*` stay open.
- `VCF_ALLOWED_HOSTS` (comma list of host names, no ports) and Render's `RENDER_EXTERNAL_HOSTNAME`: a request to any other Host gets `421 { error: { code: "bad-host" } }`. `/health` is exempt so a platform health check cannot take the service down.
- The EMR side is `EMR_VCF_TOKEN`, `EMR_VCF_URL` and `EMR_VCF_ALLOWED_HOSTS` (EMR repo, `src/vcf/client.js`).

## Not here yet

The Fill page itself (T-072d), extraction (T-073), CDS Hooks (T-074), authentication, HTTPS, HEAD/OPTIONS, rate limiting. The `docs/EMR-INTEGRATION.md` guide is T-075.

## Where relationships come from (S5.09d3b)
`/suggest`, `/relationships` and CDS Hooks use **only** the installed connectome slices in `<root>/slices` (or `--slices <folder>`; the list is `installed.json`) (checksum verified; draft relations only with `--demo`). Relationship ids are the slice relation ids and version `a.b.c` is given as `a*10000 + b*100 + c`. Anything the reader leaves out is listed in `/health` (`problems.slices`).
Relationships written or reviewed inside VCF (the review command `src/relationships/review.js` was removed in S5.09d4b3; the route `POST /authoring/relationships` is gone since S5.09d4b2 and answers 404) are **never served** (since S5.09d4b4a `/suggest`, `/relationships` and CDS Hooks do not read `relationships/` at all); write and review relations in the Marketplace (owner decision 2026-12-10, D-11). A folder without `installed.json` gives no relationships and no suggestions, and `/health` lists `no-install-list` under `problems.slices` (status `degraded`).

## Admin: Marketplace (S5.16b)
Only with `--allow-admin` (loopback host) and `--market DIR` (a local Marketplace folder with `install-list.json`). Installed copies go to `--installed DIR` (default `<root>/market-installed`, ignored by git). No network. Same-origin guard as the other admin routes.

| Route | Body | Result |
|---|---|---|
| `GET /admin/market` | | `{ offered: [...], installed: [...] }` (offered = entries that fit `vcf`, with `draft` true unless reviewed or published; S12.15a: a `pack` entry also carries `contents` `{ dependsOn, parts: [{ list, count, here }] }` read from its checksum-verified manifest, or `null` if unreadable) |
| `POST /admin/market/install` | `{ kind, id, version }` | `{ installed: [...] }` after the sha256 checks |
| `POST /admin/market/install` with `kind: "pack"` (S12.08b) | `{ kind: "pack", id, version }` | as above; the pack item carries `relations` (ids installed) and `skipped` (`list`, `id`, `version`, `reason` for every part VCF cannot install). Installed, not activated |
| `GET /admin/packs` (S12.08c) | none | `{ packs: [{ id, version, status, title, on, relations, speaking, hidden, skipped }] }`: `speaking` relations can suggest now, `hidden` are on but not usable (a draft pack while demo is OFF) |
| `PUT /admin/packs` (S12.08c) | `{ pack, on }` | the same list after the change; switching a pack on or off moves its relations together, and off removes only what the pack turned on. Same-origin guard as the other admin routes |

Refusals change nothing: `409 no-market` (no folder given), `409 no-list` / `bad-list` / `bad-record`, `404 not-offered`, `422 checksum-mismatch` / `bad-path` / `no-file` / `not-installable`. Installing is not activating. Activate with `PUT /admin/relations` `{ "activated": ["<relation id>"] }` (the whole list: ids left out are switched off); the next `/suggest` uses it, no restart. Draft relations still need demo mode: switch it on the admin page or with `GET/PUT /admin/demo` (`{ "demo": true|false }`, S12.03; default off, `--demo` is only the start value; held in memory, no restart needed).

Install (S5.16c2) also checks and pins each `encyclopedia-element` file the set names (checksums from the Marketplace `encyclopedia/index.json`), converts the set to a slice, writes it as `<set id>.slice.json` in the slices folder and lists it in that folder's `installed.json`. Its relations are not activated; after an update they must be activated again. The default slices folder is `<root>/slices`, which is tracked by git. More refusals: `422 bad-set` / `no-element` / `bad-element` / `ambiguous-element` (listed twice) / `bad-slice`; `409 bad-slice-list`, `slice-exists` (a file VCF did not install is in the way), `slice-conflict` (differs from an installed relation or code).

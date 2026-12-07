# Extract (T-073a)

> **PROTOTYPE. Synthetic data only. Not for clinical use.**

`src/runtime/extract.js` turns a **completed** QuestionnaireResponse into a FHIR R4 **Bundle of Observations**. It is **simple observation-based extraction, not SDC `$extract`**: no expressions, no conversion, nothing guessed. It uses only what the form itself declares (item code, UCUM unit, the `observationExtract` flag, F-016). Decision F-043.

```
extract(questionnaire, response, { subject? })  ->  { status, code?, message?, errors?, questionnaire, observations, skipped, bundle }
checkExtracted(bundle)                          ->  { ok, errors: [{ code, path, message }] }
```

Pure: no clock, no network, no randomness; inputs are never mutated and the result shares nothing with them. Any option other than `subject` throws `TypeError`.

## What is extracted

An item is extracted only if **all** of these hold; otherwise it is listed in `skipped` with a reason.

| Rule | Skip reason |
| --- | --- |
| The item has the `observationExtract` extension with `valueBoolean: true` (items without it are not mentioned at all) | (not listed) |
| The item type is `decimal` or `integer` | `type-not-extractable` |
| It has exactly one answer, a finite number of the item's type (integer items: a whole number) | `no-answer`, `bad-answer` |
| The item declares a UCUM unit (`questionnaire-unit`, system `http://unitsofmeasure.org`) | `no-unit` |
| The item carries a LOINC code | `no-loinc-code` |

If nothing is extracted the status is `nothing-to-extract` (no Bundle). If something is, the status is `ok`, even when other items were skipped.

## Shape of each Observation

Written for the analytics importers (`docs/REUSE-MAP.md` section 2d), which read only `coding[0]`, only a top-level value and `valueQuantity.unit`:

```json
{
  "resourceType": "Observation", "id": "vcf-<12 hex>-1", "status": "final",
  "category": [{ "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/observation-category", "code": "vital-signs" }] }],
  "code": { "coding": [{ "system": "http://loinc.org", "code": "8310-5", "display": "Body temperature" }] },
  "subject": { "reference": "Patient/<id>" },
  "effectiveDateTime": "<the response's authored, as written>",
  "valueQuantity": { "value": 38.5, "unit": "Cel", "system": "http://unitsofmeasure.org", "code": "Cel" }
}
```

- `code.coding[0]` is the item's LOINC code; any other item codes follow it.
- `unit` and `code` are both the UCUM code (a display string such as "°C" would not match the importers' range tables).
- **Blood pressure is two Observations** (8480-6 and 8462-4, `mm[Hg]`), never a panel with `component[]`, which the importers ignore.
- `status`: `final` for a `completed` response, `amended` for an `amended` one.
- `category` comes from the item-kind extension: `measurement` gives `vital-signs`, `lab` gives `laboratory`, anything else has none (as in `fixtures/bundles/`). It is a label, not a clinical claim.
- `id` is `vcf-<first 12 hex of the sha256 of the canonical response>-<n>`: the same response always gives the same ids, a changed response new ones.
- The Bundle is `collection`, tagged synthetic, and holds **Observations only** (no Patient and no QuestionnaireResponse; the importers ignore the latter).

## Subject

The importers need `Patient/<id>`. The Fill page's responses carry **no `subject`**, so the caller passes `{ subject: 'Patient/<id>' }`. It is used only when the response has none; if the response has one too, they must agree (`subject-mismatch`).

## Refusals (`status: 'refused'`, nothing extracted)

| Code | When |
| --- | --- |
| `bad-input` | the questionnaire is not an object |
| `unsupported-form` | the form is outside the v1 item subset (F-018) |
| `bad-response` | not a valid response for this form (the renderer's `errors` are returned), no valid `authored` |
| `wrong-form` | the response's `questionnaire` is not this form's `url|version` |
| `not-final` | status is not `completed` or `amended` (in-progress, entered-in-error, stopped) |
| `no-subject` | no subject anywhere, or one that is not `Patient/<id>` |
| `subject-mismatch` | response and option disagree |

## CLI

```
node src/runtime/extract.js --form forms/drafts/body-temperature.json --response response.json --subject Patient/p1 --out observations.json
```

`--form` takes a `vcf/form/1` file or a bare Questionnaire. Without `--out` the Bundle is printed. `--out` never overwrites an existing file. Exit code 1 when nothing was extracted (the reason is printed), 2 for bad usage.

## HTTP route and Fill page (T-073b, F-044)

`POST /extract?formId=ID[&version][&subject=Patient/ID]` (`docs/API.md`) runs `extract` on the posted response; a refusal is a 422 with the runtime's code. After a response is built, the Fill page sends it (and only it) to this route with the subject taken from the `patientId` that `/prefill` returned, and shows **Download Observations (local file)** (a `data:` link, nothing saved on the server). If the file names no patient the page says so and offers no link.

## Not built (backlog)

Category for other item kinds; coded answers as `valueCodeableConcept`; panel Observations; unit conversion.

## Tests

`node src/runtime/extract.js --selftest` (part of `npm test`): the three starter forms, determinism, subject rules, refusals, skip reasons, frozen inputs, `checkExtracted` bad cases, and a round trip: the extracted Observations are merged into synthetic records, pass `checkBundle` (T-060), and `resolveContext` (T-061) reads the values back as the latest ones.

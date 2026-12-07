# VCF contracts (T-010)

Prototype. Synthetic data only. Not for clinical use.

Source of truth: `src/forms/schema.js` (validators, constants, checksum). JSON Schemas in `docs/schemas/` are **generated** from it (`node scripts/gen-schemas.js`); the selftest fails if they drift. Examples are in `docs/examples/`.

Every contract has a `format` field. Every object is closed: a field not listed here is refused (`unknown-field`). Validators return `{ ok, errors: [{ code, path, message }] }`.

Contracts still to come: `vcf/relationship/1` and `vcf/suggestion/1` (T-012). A package here only **references** relationships by id, version and checksum.

## Code systems

| Key | URI used in `system` and in concept ids |
| --- | --- |
| SNOMED CT | `http://snomed.info/sct` |
| LOINC | `http://loinc.org` |
| ICD-10 | `http://hl7.org/fhir/sid/icd-10` |
| RxNorm | `http://www.nlm.nih.gov/research/umls/rxnorm` |

A **concept id** is `<system URI>|<code>`, for example `http://loinc.org|8310-5`. A code has 1 to 64 characters, no whitespace and no `|`.

## vcf/concept/1

A coded term. The trigger side of a relationship.

| Field | Rule |
| --- | --- |
| `format` | `"vcf/concept/1"` |
| `system` | one of the four URIs above |
| `code` | see above |
| `display` | 1 to 300 characters |
| `version` | terminology release or demo-subset label, 1 to 64 characters |
| `status` | `unverified`, `verified`, `retired` |
| `id` (optional) | if present, must equal `system|code` |

`unverified` is the status of every demo code until T-020 checks it against its source.

## vcf/form/1

A FHIR SDC Questionnaire with governance metadata.

| Field | Rule |
| --- | --- |
| `format` | `"vcf/form/1"` |
| `id` | lower-case slug: `a-z`, `0-9`, `-`, starts with a letter or digit, up to 64 characters |
| `version` | whole number from 1 |
| `status` | `draft`, `reviewed`, `released`, `retired` |
| `title` | 1 to 200 characters |
| `contextConcepts` | non-empty list of concept ids, no duplicates |
| `questionnaire` | object with `resourceType: "Questionnaire"`. This contract checks only that; the full check is `validateFormDeep` (T-011) |
| `origin` | `human`, `llm`, `import` |
| `provenance` | `{ source (required), sourceVersion (optional) }` |
| `createdBy` | 1 to 120 characters (a role or name; real identity is in the backlog) |
| `reviewedBy` (optional) | 1 to 120 characters |
| `checksum` | `sha256:` and 64 hex characters, must match the content |

Cross-field rules:

- `reviewed` and `released` need `reviewedBy`, whatever the `origin`. An `llm`-origin form is no exception.
- `draft` cannot carry `reviewedBy`.
- A `retired` form may or may not carry `reviewedBy`.

## vcf/package/1

The unit that is released: forms and relationships together. In T-010 a package only lists references.

| Field | Rule |
| --- | --- |
| `format` | `"vcf/package/1"` |
| `id` | slug, as for forms |
| `version` | whole number from 1 |
| `status` | `draft`, `released`, `retired` |
| `forms` | non-empty list of `{ id, version, checksum }`, one entry per form id |
| `relationships` | list of `{ id, version, checksum }`, one entry per relationship id, may be empty |
| `checksum` | as for forms |

What a release must also satisfy (every referenced form and relationship exists, is reviewed, matches its checksum; no `proposed` relationship) is T-053, not this contract.

## Checksum

`checksum = "sha256:" + hex(SHA-256(canonicalJson(object without its own checksum field)))`.

`canonicalJson` writes object keys in sorted order, no whitespace, arrays in their given order, strings as JSON, UTF-8. `undefined` fields are dropped. Numbers must be finite. The same content always gives the same checksum, whatever the key order. `seal(x)` returns a copy with the checksum set.

## Not checked by these contracts

- Whether a concept code is a real code in its system (T-020, T-021).
- Whether the Questionnaire is valid for VCF v1 (SDC profile, item codes and kinds, units, `enableWhen`): `src/forms/questionnaire.js` (T-011, see `docs/SDC-NOTES.md`). Use `validateFormDeep(form)` to run both checks together; it also requires `questionnaire.version` to equal the form's version.
- Whether stored files are immutable or audited (T-040, T-041).

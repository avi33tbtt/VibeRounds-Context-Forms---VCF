# Prefill (T-071)

> **PROTOTYPE. Synthetic data only. Not for clinical use.**

`src/runtime/prefill.js` copies values from a patient's Observations into the matching items of a form. It is **simple prefill, not SDC `$populate`**: there are no expressions, no CQL and no unit conversion. A form item is filled only when **it carries the same code as an Observation** in the resolved context (T-061, which already keeps the latest usable Observation per code).

```js
const { resolveContext } = require('./src/runtime/context');
const { prefill } = require('./src/runtime/prefill');
const ctx = resolveContext(bundle, { asOf: '2026-12-07' });
const r = prefill(form.questionnaire, ctx, { authored: '2026-12-07T10:00:00Z' });
// r.prefilled  what was filled, with the value, unit and where it came from (observation id, date, age in days)
// r.leftEmpty  every other answerable item, with the reason it stays empty for the person
// r.raw        { linkId: 'text' } for ui/renderer.js
// r.response   an in-progress QuestionnaireResponse (only if `authored` is given and something was filled)
```

## What gets filled

| Item | Filled when |
| --- | --- |
| `decimal`, `integer`, `quantity` | one of its codes has an Observation whose value is a plain number, whose unit **equals** the unit the item declares, and that is not dated after `asOf` |
| `integer` | the value is also a whole number (never rounded) |
| `boolean`, `date`, `dateTime`, `string`, `text`, `choice` | never (`type-not-prefillable`): an Observation value does not say which option or text is meant |

Everything else stays empty and is listed under `leftEmpty` with one of these reasons: `no-code`, `no-observation`, `type-not-prefillable`, `value-type-mismatch`, `unit-mismatch`, `not-a-whole-number`, `not-representable`, `future-dated`, `not-accepted-by-form`.

## Safety notes

- A prefilled value is a **proposal**. Each one carries `source.date` and `source.ageDays`; the Fill page (T-072) must show them. There is no age cut-off in v1 (backlog): a two-year-old blood pressure is filled, with its age.
- The response is always `in-progress`. It is never `completed`, and the runtime does not count it as a completed form (tested), so prefilling can never suppress a suggestion.
- Values are never converted: 66 mmol/mol is not turned into a percentage.
- Nothing is read from the clock; `authored` is passed in. Inputs are never changed.
- Wired into the HTTP API by T-072a: `POST /prefill?formId=ID` (body: a Bundle) returns this result for one form; see `docs/API.md` and F-035.

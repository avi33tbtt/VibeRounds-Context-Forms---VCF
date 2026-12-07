# UI-CHECK: hand checks for the screens

> Prototype. Synthetic data only. Not for clinical use. These checks are done **by hand in a real browser**; the automated tests (`npm test`, `src/ui/ui-check.js`) only cover the code behind the screens, never the real DOM. Record the result, date, browser and your name under each section when you run it.

## Fill page (T-072e)

**Needs:** Node >= 18, a modern desktop browser (Chrome, Edge, Firefox or Safari). Nothing is installed or downloaded.

**Content used:** the three starter drafts in `forms/drafts/` and the **proposed** demo relationship `relationships/drafts/fever-temperature.json` (SNOMED CT Fever -> `body-temperature`; not reviewed, never to be reviewed; the rule suppresses the suggestion when a temperature was recorded or the form was completed in the last 7 days). Because it is only `proposed`, it appears **only** with `--demo`, always labelled **DEMO**.

### Steps

| # | Do | Expect |
| --- | --- | --- |
| 1 | `node src/server/app.js --demo`, open `http://127.0.0.1:3000/ui/fill.html` (use the port the server prints) | Page loads. Banner "Prototype. Synthetic data only. Not for clinical use." A file picker. No other controls. |
| 2 | Choose `fixtures/bundles/fever-no-temperature.json` | Status "Done.". One card for `body-temperature`, with a visible **DEMO** label first, the text "Consider the form ... (available)", matched and missing lists, an **Open form** button. |
| 3 | Click **Open form** | Status "Form ready. Nothing was prefilled.". Line "Form body-temperature, version 1, status draft (demo) ...". The form is empty. |
| 4 | Enter `38.5` in the temperature field, press Submit | A QuestionnaireResponse appears (`valueDecimal` 38.5, canonical `urn:vcf:questionnaire:body-temperature|1`), a **Download response (local file)** link, status "Response ready. Saved nowhere: use the download link." |
| 5 | Click the download link | A `.json` file is saved. It opens and holds the same response. (This is the `data:` link under the page's CSP.) |
| 6 | Choose `fixtures/bundles/fever-recent-temperature.json` | The old card, form and response are gone. No card. A section "Not suggested, and why" names `body-temperature`. |
| 7 | Choose `fixtures/bundles/empty.json` | "No form suggested for this file." |
| 8 | Choose `fixtures/prefill/dm2-with-hba1c.json`. This bundle has no Fever relationship, so no card appears; to open the HbA1c form, use the browser console is **not** needed: skip this step unless a reviewed DM2 -> HbA1c relationship exists (T-082). | (skipped for now) |
| 9 | Choose a file that is not a FHIR Bundle (e.g. `package.json`) | A plain message, no request is made (browser network tab shows none). |
| 10 | Stop the server, choose a file again | "Cannot reach the VCF server." |
| 11 | In the browser's network tab: every request during steps 2-7 | Only `/ui/...`, `/suggest`, `/prefill`, `/extract`, `/forms/...` on the same origin. Nothing else. |
| 12 | Narrow the window to about 390 px wide | Everything stays readable; no sideways scrolling of the page. |
| 13 | (T-073b) Repeat steps 2-4 (Fever file, open the form, enter `38.5`, Submit) | Under the response a **Download Observations (local file)** link appears. The network tab shows one `POST /extract?formId=body-temperature&version=1&subject=Patient%2F...` on the same origin. |
| 14 | (T-073b) Click the Observations link | A `.json` file is saved: a `collection` Bundle with one Observation (LOINC `8310-5`, value `38.5`, unit `Cel`, subject `Patient/<id>`, `effectiveDateTime` = the response's `authored`). |

### Scripted run (optional)

`scripts/ui-check-fill.js` drives steps 1-7 and 9-12 in a real browser with Playwright (not part of `npm test`, nothing added to `package.json`):

```
npm i --no-save playwright && npx playwright install chromium    # once
node scripts/ui-check-fill.js [--headed] [--browser chromium|firefox|webkit]
```

It starts `node src/server/app.js --demo --port 0` itself, prints PASS/FAIL per step and a result row to paste below. Step 8 is reported as skipped. It checks the page's behaviour in a real DOM (including the `data:` download under the CSP, the network list and the 390 px width), but it is **not a human look** at the screen: still open the page once yourself and say so in Notes.

### Result

| Date | Browser | By | Steps passed | Notes |
| --- | --- | --- | --- | --- |
| (not run yet) | | | | |

Step 8 is intentionally open: the page can only open a form that a suggestion offers, and no DM2 relationship exists until T-082. The prefilled path is covered in code by `src/ui/ui-check.js` (section 8) with the real server.

## Form builder (T-034)

(not written yet)

## Relationship mapper (T-052)

(not written yet)

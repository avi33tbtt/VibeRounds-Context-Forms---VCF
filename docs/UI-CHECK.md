# UI-CHECK: hand checks for the screens

> **Since S5.09d4a (2026-12-10):** the two demo relationships moved to `fixtures/relationships/` (test material only). The demo server suggests from `slices/`, so relationship ids and the label differ from the steps below (`type-2-diabetes-signals-hba1c`, `fever-signals-body-temperature`, `draft`).

> Prototype. Synthetic data only. Not for clinical use. These checks are done **by hand in a real browser**; the automated tests (`npm test`, `src/ui/ui-check.js`) only cover the code behind the screens, never the real DOM. Record the result, date, browser and your name under each section when you run it.

## Fill page (T-072e)

**Needs:** Node >= 18, a modern desktop browser (Chrome, Edge, Firefox or Safari). Nothing is installed or downloaded.

**Content used:** the three starter drafts in `forms/drafts/` and the **proposed** demo relationship `relationships/drafts/fever-temperature.json` (SNOMED CT Fever -> `body-temperature`; not reviewed, never to be reviewed; the rule suppresses the suggestion when a temperature was recorded or the form was completed in the last 7 days). Because it is only `proposed`, it appears **only** with `--demo`, always labelled **DEMO**.

### Steps

| # | Do | Expect |
| --- | --- | --- |
| 1 | `node src/server/app.js --demo`, open `http://127.0.0.1:8080/ui/fill.html` (use the port the server prints) | Page loads. Banner "Prototype. Synthetic data only. Not for clinical use." A file picker. No other controls. |
| 2 | Choose `fixtures/bundles/fever-no-temperature.json` | Status "Done.". One card for `body-temperature`, with a visible **DEMO** label first, the text "Consider the form ... (available)", matched and missing lists, an **Open form** button. |
| 3 | Click **Open form** | Status "Form ready. Nothing was prefilled.". Line "Form body-temperature, version 1, status draft (demo) ...". The form is empty. |
| 4 | Enter `38.5` in the temperature field, press Submit | A QuestionnaireResponse appears (`valueDecimal` 38.5, canonical `urn:vcf:questionnaire:body-temperature|1`), a **Download response (local file)** link, status "Response ready. Saved nowhere: use the download link." |
| 5 | Click the download link | A `.json` file is saved. It opens and holds the same response. (This is the `data:` link under the page's CSP.) |
| 6 | Choose `fixtures/bundles/fever-recent-temperature.json` | The old card, form and response are gone. No card. A section "Not suggested, and why" names `body-temperature`. |
| 7 | Choose `fixtures/bundles/empty.json` | "No form suggested for this file." |
| 8 | (T-082) Choose `fixtures/prefill/dm2-with-hba1c.json`, click **Open form** | One **DEMO** card for `hba1c`. The form is prefilled with `8.2`, with a note naming the source Observation, its date 2026-08-20 and its age in days. The value can be changed. |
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

It starts `node src/server/app.js --demo --port 0` itself, prints PASS/FAIL per step and a result row to paste below. The script still reports step 8 as skipped, so do it by hand. It checks the page's behaviour in a real DOM (including the `data:` download under the CSP, the network list and the 390 px width), but it is **not a human look** at the screen: still open the page once yourself and say so in Notes.

### Result

| Date | Browser | By | Steps passed | Notes |
| --- | --- | --- | --- | --- |
| 2026-12-08 | Chromium (Playwright) | Claude (scripted) | 1-7, 9-12; 8, 13, 14 not run | Automated, not a human look. |
| 2026-12-08 | Chromium (Playwright 1.65) | Claude (scripted) | 1-14 | Steps 8, 13, 14 by an extra throwaway script. Not a human look; real phone layout not seen. |

Step 8 uses the proposed demo relationship `relationships/drafts/dm2-hba1c.json` (T-082). The rest of that chain, into the case analytics app, is in [`DM2-WALKTHROUGH.md`](DM2-WALKTHROUGH.md).

## Form builder (T-034)

**Use a scratch folder.** Saving a new draft into the repo's `forms/drafts/` makes `npm test` fail, because the starter-form test expects exactly the three starters there.

| # | Do | Expect |
| --- | --- | --- |
| 1 | `node src/server/app.js --allow-authoring --demo --root ../vcf-scratch`, open `http://127.0.0.1:8080/ui/builder.html` | Page with the prototype banner. |
| 2 | Form: id `body-temperature`, title `Body temperature`, version `1`, your name | |
| 3 | Search `temperature`, press **Use** on LOINC `8310-5` | Code, system, text and kind `measurement` are filled in. |
| 4 | Item id `body-temperature`, type `decimal`, tick Required, leave the unit empty, **Add item**, **Check and preview** | An error naming item "body-temperature" and the missing unit. No preview. |
| 5 | **Remove** the item, repeat step 3, enter unit `Cel`, add it again, **Check and preview** | "The form passes the checks. Not saved." and the form JSON. |
| 6 | **Save draft** | "Saved forms/drafts/body-temperature.json"; the file is in the scratch folder. |
| 7 | Add a `boolean` item (kind `other`, any code), then a `string` item shown only when the boolean `=` `true`; **Check and preview** | The JSON has `enableWhen` with `answerBoolean: true`. |
| 8 | Add a `choice` item (kind `other`) with options `a = Alpha` and `b = Beta`; **Check and preview** | The preview shows a list with Alpha and Beta; the JSON has two `answerOption` entries. A repeated code is refused. |
| 9 | Restart without `--allow-authoring`, press **Search** after typing | "Authoring is off. Start the server with --allow-authoring." |
| 10 | Narrow the window to about 390 px | No sideways scrolling. |

| Date | Browser | By | Steps passed | Notes |
| --- | --- | --- | --- | --- |
| 2026-12-08 | Chromium (headless, Playwright) | Claude | 1-10 | Step 7 used SNOMED CT as the system with made-up codes. At step 9 the error list from step 8 stays on screen. |

## Relationship mapper (T-052)
Removed 2026-12-10 (S5.09d4b1, owner decision): relationships are written and reviewed in the Marketplace.

## AI settings (T-100a)

Needs your own OpenRouter key (use one with a low spending limit; a `:free` model slug is fine). The key stays in this browser.

| # | Do | Expect |
| --- | --- | --- |
| 1 | `node src/server/app.js --demo`, open `http://127.0.0.1:8080/ui/llm.html` | Page with the prototype banner; "No key saved. No model saved." |
| 2 | Type a key and a model slug (for example `vendor/model:free`), press **Save in this browser** | "Saved in this browser only..."; the key field is empty again; the summary shows the model and "ends in" the last 4 characters, never the whole key. |
| 3 | Reload the page | Model is filled in; summary still shows the last 4 characters; key field empty. |
| 4 | Press **Test connection** | "Connected. The model answered." (or a plain sentence such as "Unauthorized: OpenRouter rejected the API key"). |
| 5 | Browser developer tools, Network tab, press **Test connection** again | One request, to `openrouter.ai` only; none to the VCF server. Nothing about the key in the VCF server's console. |
| 6 | Developer tools, Console | No Content-Security-Policy errors. |
| 7 | Open `/ui/fill.html` and look at its response headers | `connect-src 'self'` only: the Fill page cannot reach OpenRouter. |
| 8 | Type a bad key (`short`) and press **Save** | An error; the saved key is unchanged. |
| 9 | Press **Remove from this browser**, reload | "No key saved. No model saved." |
| 10 | Narrow the window to about 390 px | No sideways scrolling. |

Draft panel (T-100b). Start the server as `node src/server/app.js --demo --allow-authoring --root ../vcf-scratch` (a scratch folder: saving a draft into the repo's `forms/drafts/` makes `npm test` fail).

| # | Do | Expect |
| --- | --- | --- |
| 11 | Press **Draft form** with no concept chosen | "Choose a concept first." Nothing sent. |
| 12 | Search `temperature`, press **Use** on Body temperature, leave the name empty, **Draft form** | "Enter your name first". No request to openrouter.ai in the Network tab. |
| 13 | Enter your name, **Draft form** | "The draft passes the checks. Not saved." and the form JSON with `"origin": "llm"` and `"status": "draft"`; `createdBy` is your name. Nothing in the scratch folder yet. |
| 14 | Read the draft: are the codes and the unit right? | You decide. The checks do not verify that a code is real. |
| 15 | **Save draft** | "Saved forms/drafts/llm-body-temperature.json (origin llm, draft, not reviewed)."; the file is in the scratch folder. |
| 16 | Restart without `--allow-authoring`, **Draft form** | "Authoring is off. Start the server with --allow-authoring." |
| 17 | If the model answers with prose or a refused draft | A plain sentence or the list of reasons; nothing saved. |

Proposal panel (T-101): removed in S5.09d4b2 (D-11). `/ui/llm.html` has no relationship panel; steps 18 to 25 no longer exist.

Log (T-102). Same scratch-folder server as above.

| # | Do | Expect |
| --- | --- | --- |
| 26 | Draft a form (step 13) | The scratch folder now has `forms/audit-llm.jsonl` with one new line per press: the prompt messages and the raw model answer, your name, the model. The key is not in it. |
| 27 | Make the model answer wrongly (for example a model that adds prose) | The page refuses the answer, and the log still has the line. |
| 28 | Restart without `--allow-authoring`, press **Draft form** | "Authoring is off": no log, no draft. |

| Date | Browser | By | Steps passed | Notes |
| --- | --- | --- | --- | --- |
| 2026-12-08 | Chromium (Playwright 1.65) | Claude (scripted) | 1, 2, 3, 5 (request goes to openrouter.ai only; sandbox cannot reach it), 6, 7, 8 (loosely), 9, 10, 11 | Not run: 4 and 12-28 (need a real key, owner). Not a human look. |

## Shared look (S5.05, EMR-1)

The pages take their colours, radius and spacing from `ui/vcf-ui.css`, which holds the Case analytics app's tokens verbatim (pinned by `src/ui/ui-style.js`, which is in `npm test`) and VCF layout built only from them. A page is done when it links the sheet, has no inline `<style>`, and passes `python3 scripts/ui-check-shared.py` (Python Playwright; not part of `npm test`): at 1280px and 390px, light and dark, no sideways scroll, no console error or failed request, every button and input at least 44px high. Pages done: `fill.html` (S5.05a), `builder.html` (S5.05b), `mapper.html` (S5.05c), `llm.html` (S5.05d), `preview.html` (S5.05e). All five pages are on the shared look. `preview.html` is generated and opens from disk under a no-network CSP, so it cannot link the sheet: `scripts/build-preview.js` inlines `ui/vcf-ui.css` (run `node scripts/build-preview.js --write` after any change to the sheet; `npm test` fails if the page is stale). The server CSP is now `style-src 'self'`: no served page has inline style. The script starts the server with `--allow-authoring` on a throwaway copy of the data folders (the builder's Check needs it), so nothing is written into the repo.

Finding: the vendored light `--warn` on `--warn-bg` is 4.43 : 1, just under AA. The banner and the DEMO pill therefore use `--text` on `--warn-bg` with a `--warn` border (14.5 : 1 light, 11.0 : 1 dark). The Case app uses `--warn` text on `--warn-bg` for its banner; that is for the owner to decide there.

| Date | Browser | By | Steps passed | Notes |
| --- | --- | --- | --- | --- |
| 2026-12-09 | Chromium (Playwright, Python) | Claude (scripted) | Fill page: 1280 and 390, light and dark (4 of 4) | Fever Bundle, open form, 38.5, submit. No overflow, no console error, controls 44px. Screenshots not kept in the repo |
| 2026-12-09 | Chromium (Playwright, Python) | Claude (scripted) | Fill page and Builder page: 1280 and 390, light and dark (8 of 8) | Builder: fill the form fields, add a temperature item, Check and preview. First run failed at 390px (page 901px wide): the preview `pre` did not wrap; fixed with a general `pre` rule |
| 2026-12-09 | Chromium (Playwright, Python) | Claude (scripted) | Fill, Builder and Mapper pages: 1280 and 390, light and dark (12 of 12) | Mapper: search `fever`, fill id and rationale, refresh the list (two relationships shown). First pass, no fixes needed |
| 2026-12-09 | Chromium (Playwright, Python) | Claude (scripted) | Fill, Builder, Mapper and AI settings pages: 1280 and 390, light and dark (16 of 16) | AI page: save a dummy key and model in the browser, search demo concepts. Test connection, Draft and Propose are not pressed (the sandbox cannot reach openrouter.ai; those stay in the owner's steps 4 and 12-28). First pass, no fixes needed |
| 2026-12-09 | Chromium (Playwright, Python) | Claude (scripted) | All five pages: 1280 and 390, light and dark (20 of 20) | Preview opened from disk (file URL): fill the first field, submit. The four served pages ran under the tightened CSP `style-src 'self'` with no console error. First pass, no fixes needed |

## Install and activate a Marketplace set (S5.16c3, API only)
Start: `node src/server/app.js --demo --allow-admin --market <Marketplace folder> --slices <empty folder>`. Use `fixtures/bundles/fever-no-temperature.json` with `POST /suggest`.
1. Before installing: no suggestions.
2. `POST /admin/market/install` `{"kind":"relation","id":"core.fever-relations","version":"0.1.0"}`: 200, still no suggestions.
3. `PUT /admin/relations` `{"activated":["fever-signals-body-temperature"]}`: 200, `body-temperature` is suggested.

| Date | By | Steps passed |
| --- | --- | --- |
| 2026-12-11 | Claude (scripted, real Marketplace folder, curl) | 1 to 3 |

## Admin screen: browse, install, activate (S5.16d)
Start: `node src/server/app.js --demo --allow-admin --market <Marketplace folder> --slices <empty folder> --installed <empty folder>`, open `/ui/admin.html`.
1. Each set shows its version, draft or reviewed, and installed or not.
2. Install the fever set: it appears under Relations, unticked.
3. Tick it and Save choices. With unsaved ticks, Install asks you to save first.
4. A changed Marketplace file is refused with a checksum message.

| Date | By | Steps passed |
| --- | --- | --- |
| 2026-12-11 | Claude (scripted, headless Chromium, 1200 and 375 px) | 1 to 4; no sideways scroll, no outside request, no page errors |

## Admin screen: pathway relations beside form relations (S5.13d)
Scripted: `python3 scripts/ui-check-admin.py [out-dir]` (Python Playwright; starts its own server with a scratch slice and an empty Marketplace folder; screenshots go to out-dir). By hand: install a set with a pathway relation (for example `dm.pathway-relations`), open `/ui/admin.html`.
1. Relations has two groups: Form relations, and Pathway relations with a line saying VCF only names the pathway.
2. A pathway relation shows its pathway name and starts unticked.
3. Tick it by keyboard (Space) and Save choices: after a reload it is still ticked; untick and save turns it off.
4. At 375 px there is no sideways scroll; no page errors, no failed or outside request.

| Date | By | Steps passed |
| --- | --- | --- |
| 2026-12-11 | Claude (scripted, headless Chromium, 1200 and 375 px) | 1 to 4 |

## S12.03 demo mode switch (admin page, `--allow-admin`)
1. Open `/ui/admin.html`: the switch "Let draft relations suggest (demo mode)" is unticked, no DEMO banner, status says demo mode is off.
2. Tick it: the banner "DEMO mode is ON" appears, status says on; draft relations in the list no longer say "hidden unless VCF runs in demo mode". Untick: banner gone.
3. With it ON, a draft relation that is activated gives a suggestion labelled DEMO on the fill page; with it OFF it gives none. A reviewed relation suggests in both states.

## S12.08d disease packs (admin page, `--allow-admin`)
Automatic: `python3 scripts/ui-check-admin-packs.py [out-dir]` (Playwright; 1200 and 375 wide; 24 checks, screenshots in the out-dir). By hand, with a Marketplace folder that has a pack (`--market DIR`):
1. Open `/ui/admin.html`. Under "Disease packs" an empty list says to install one from the Marketplace list.
2. In the Marketplace list, press "Install" beside the pack. The pack appears under "Disease packs" with its name, version, review state (a draft says "draft, not reviewed") and "not active". Any part VCF cannot install (forms, Case or Cohort parts) is named under "Not installed here", with the reason. Nothing is ticked in Relations.
3. Press "Activate". The text says how many of its relations can suggest now and how many are hidden. With demo mode OFF a draft pack shows all of them hidden; switch demo ON and they speak. Its relations are ticked in the Relations list.
4. Press "Deactivate". The pack is "not active" and only the relations it turned on are unticked; one you ticked yourself before stays ticked.
5. Tick a relation without saving, then press Activate: a message asks you to save first and nothing changes.
6. Narrow the window to about 375 wide: no sideways scroll, buttons reachable by keyboard.

# Terminology (T-020)

Prototype. Demo content only. Not for clinical use.

Code: `src/terminology/index.js`. Data: `src/terminology/demo-subset.json`. Self-test: `node src/terminology/index.js --selftest` (part of `npm test`).

## API

```js
const T = require('./src/terminology');
const store = T.demoStore();
store.lookup('http://loinc.org|8310-5');        // vcf/concept/1 object, or null
store.lookup(T.SYSTEMS.loinc, '8310-5');         // same
store.info('http://loinc.org|4548-4');           // { concept, synonyms[], exampleUnit?, fsn?, termType?, sources[] }
store.search('hba1c', { system?, limit? });      // best first, [] when nothing matches
store.list(system?);                             // all concepts, sorted by id
```

Every concept is a `vcf/concept/1` object (`docs/CONTRACTS.md`) and carries `system` and `version`. Results are copies.

**Search rules.** Case-insensitive. Every word of the query must match somewhere in the concept. Order: exact code, then a whole word of the name, then a whole word of a synonym, then a substring of the name, then of a synonym, then of the code. Ties go to the shorter name, then to the id, so order never depends on load order.

## The demo subset (13 concepts)

| System | Concepts |
| --- | --- |
| SNOMED CT | `386661006` Fever, `44054006` Type 2 diabetes mellitus, `38341003` Hypertensive disorder, systemic arterial |
| ICD-10 (WHO) | `R50.9` Fever, unspecified, `E11` Type 2 diabetes mellitus, `I10` Essential (primary) hypertension |
| LOINC | `8310-5` Body temperature, `4548-4` Hemoglobin A1c/Hemoglobin.total in Blood, `85354-9` Blood pressure panel with all children optional, `8480-6` Systolic blood pressure, `8462-4` Diastolic blood pressure |
| RxNorm | `6809` Metformin (ingredient), `29046` Lisinopril (ingredient) |

All 13 have status `verified` and version `demo-subset-1`.

### What "verified" means here

Each concept was checked on **2026-12-07** against the public pages listed in `demo-subset.json` (`sources`, at least one per concept, with URL). That checks the **code and its name**. It does **not** mean checked against a licensed full release. Where a source also gave a fact VCF uses later, it is stored: `exampleUnit` for LOINC (`Cel`, `%`, `mm[Hg]`, as the sources state them) and `termType` for RxNorm. LOINC codes also pass the mod-10 check digit at load time.

Source notes worth knowing:

- **ICD-10 is the WHO edition** (F-011). `E11` is titled "Type 2 diabetes mellitus" in the 2019 WHO release; older WHO editions call it "Non-insulin-dependent diabetes mellitus", kept as a synonym. `R50.9` was read on the WHO browser itself; `I10` through WHO's own Antenatal Care IG concept map; `E11` through OpenCodelists' copy of the 2019 release and UK Biobank. WHO's browser is a script-driven page, so `E11` and `I10` were not read on it directly.
- **SNOMED CT** displays are preferred-style names without the semantic tag; the full name is in `fsn`. The sources for these three codes are public FHIR IG pages and code-lookup sites, not the SNOMED CT browser.
- **RxNorm** was checked through a public mirror of RxNorm data (NDC List), not the NLM RxNav API.
- Display names for the SNOMED CT hypertension concept and for synonyms are those the sources list. No synonym was added from memory.

## Your own licensed SNOMED CT (RF2)

VCF never ships SNOMED CT. To use a release you downloaded under your own licence, unzip it and point VCF at the folder:

```js
const extra = T.loadSnomedRf2('/path/to/SnomedCT_...');   // or set VCF_SNOMED_RF2, or use terminology/licensed/snomed
const store = T.demoStore({ extra });                       // loaded concepts replace demo ones with the same id
```

It reads the `Snapshot` Concept and Description files, keeps active concepts with an active English fully specified name, and takes active English synonyms. `{ codes: [...] }` loads only those concepts (saves memory). The version is `rf2-<release date>` from the file name, or pass `{ version }`.

It throws `TerminologyError` with a code and a plain message: `rf2-path-missing` (says what to download and which variable to set), `rf2-not-a-folder`, `rf2-files-not-found`, `rf2-version-unknown`. `terminology/licensed/` is in `.gitignore`. The self-test runs the loader on a small **synthetic** release it builds in a temp folder; no SNOMED CT release has been run through it. Run it on a real release before relying on it.

The same demo-first approach for ICD-10 and RxNorm loaders is not built; the plan asks only for the SNOMED CT loader. LOINC full-release loading is in the VCC-FHIR repo (`loadLoincCsvFile`) and is not copied here.

## Not done here

Trigger equivalence ("fever" in SNOMED CT is the same trigger as `R50.9`) is T-021. Search does not rank by clinical meaning, only by text match.

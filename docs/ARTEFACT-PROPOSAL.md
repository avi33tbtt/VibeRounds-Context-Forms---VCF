# Proposal: VCF content in the Marketplace (T-090)

> **PROTOTYPE. Synthetic data only. Not for clinical use.**
> Proposal only. No repository other than VCF was changed. Based on reading the Marketplace at `1abc931` (2026-12-06); its scripts were not run. This closes REUSE-MAP question Q5 for the documents read.

## What stands in the way

| Marketplace today | Effect on VCF |
| --- | --- |
| `CONTRIBUTING.md` rule 6: **no FHIR resources as artefacts** (ED-7, ED-20), no licensed code lists. | An SDC form **is** a FHIR Questionnaire. `sdc-form` as an artefact needs the owner to change this rule. |
| `docs/PUBLISHING.md`: only elements, element groups, analytics packages, pathways and rule packs can be published; CI checks with a pinned CCIS. | A new type needs support in CCIS and a new pin first. |
| Index entries carry a CCIS validation record, and an entry that did not pass is refused. | VCF must not write a CCIS "passed" record for checks CCIS did not run. |
| Artefacts come from the Studio or CCIS `market-build`. | A VCF export cannot be added by hand. |

## Proposed types

| | `sdc-form` | `form-relationship` |
| --- | --- | --- |
| Holds | a released `vcf/form/1`, including its Questionnaire | a reviewed `vcf/relationship/1` |
| `id` | `vcf.form.<form id>` | `vcf.rel.<relationship id>` |
| `version` | VCF version `N` written `N.0.0` | the same |
| `references` | none | one `{ id, type: "sdc-form", version }` |
| Publishable only if | released, with a named reviewer | `reviewed`, with reviewer, evidence and context; its form is published |
| Never | draft forms | draft, proposed or retired relationships |

- The file is the canonical JSON of the VCF object; the index `checksum` is the sha256 of the **file bytes**. This is not the object's own `checksum` field, which leaves that field out. Whether VCF's canonical JSON matches `ccis-canonical-json/1` byte for byte is **not verified**.
- The index reference of a relationship always names the form version in the same package, even if the relationship pins none; the relationship object itself is not changed.
- Entry `status` stays `draft` until the Marketplace's own review rules are met. A VCF review does not replace them (the reviewer must not be the author, and clinical wording needs a clinician owner).
- Retiring: there is no unpublish in the Marketplace, so a retired relationship cannot be withdrawn there. This is open on their side.

## Two routes

1. **New artefact types in `ccis-market/1`.** Needs: the rule 6 change, CCIS validators for both types, a new CI pin, and catalog support.
2. **A separate `vcf/` section, like the existing `fhir/` section:** files copied byte for byte with a manifest (source commit and sha256 of each file), added by an import script. Leaves `index.json` and CCIS untouched. Needs: that script, catalog support and the owner's agreement.

**Recommended: route 2.** It is much smaller and does not require CCIS to validate FHIR. The cost: CCIS apps would not discover or check these forms.

## Decision needed before publishing

Choose route 1, route 2 or neither. T-091 can still build a local Marketplace-**shaped** folder in `export/`, but that folder is not accepted by the Marketplace as it stands.

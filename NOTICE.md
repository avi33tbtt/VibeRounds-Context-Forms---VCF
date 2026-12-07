# NOTICE

VCF is a prototype. Synthetic data only. Not for clinical use.

## Terminology licensing

- **LOINC®** is copyright © Regenstrief Institute, Inc. and the LOINC Committee, and is available at no cost under the license at https://loinc.org/license/. LOINC® is a registered United States trademark of Regenstrief Institute, Inc. Demo subsets only.
- **SNOMED CT®** is a registered trademark of SNOMED International. No SNOMED CT release is ever committed to this repository. VCF ships a tiny demo subset and a loader for a licensed RF2 release the user supplies from their own path (`terminology/licensed/` is git-ignored). Use of SNOMED CT requires a licence from SNOMED International or the relevant National Release Centre.
- **ICD-10**: demo subset only. Check the licence of the edition you load.
- **RxNorm**: demo subset only. Source: U.S. National Library of Medicine.

## Vendored code

Any file copied from a sibling repo lives in `vendor/` with a header giving source repo, path and commit, and is listed in `vendor/PROVENANCE.json`.

# Demo bundles

Seven synthetic FHIR R4 bundles (one Patient each, as VCF requires) to try the upload page `/ui/fill.html` and see every kind of answer.
Draft / synthetic: no real patient data. Dates are written for about 11 Dec 2026 (VCF uses today's date unless `asOf` is given), so cases 5 and 6 turn into "suggested" once the recent reading passes 7 days (temperature) or 90 days (HbA1c).

Before uploading: start VCF with `node src/server/app.js --demo --allow-admin`, open `/ui/admin.html`, tick the fever and type 2 diabetes relations and click Save choices.

| File | Expected |
|---|---|
| demo-1-fever-no-temperature.json | Body temperature form. |
| demo-2-dm2-no-hba1c.json | HbA1c form. |
| demo-3-fever-old-temperature.json | Body temperature form. |
| demo-4-dm2-old-hba1c.json | HbA1c form. |
| demo-5-fever-recent-temperature.json | no form, listed under Not suggested, and why. |
| demo-6-dm2-recent-hba1c.json | no form, listed under Not suggested, and why. |
| demo-7-htn-only.json | nothing suggested. |

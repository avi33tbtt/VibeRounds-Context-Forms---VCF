# DECISIONS

Non-obvious choices, one entry per decision (`F-001`, `F-002`, ...). Mirrors PLAN.md §6.

- **F-001**: Node/CommonJS, JSON-file storage, no DB in v1 (matches sibling apps).
- **F-002**: Scope is forms + relationships + SDC enablement only; analytics are consumed, never rebuilt.
- **F-003**: A contextual element is a coded concept and/or a small SDC form; a form is a real SDC Questionnaire.
- **F-004**: Only `reviewed` relationships suggest; suggestions are read-only; draft fires only in labelled demo mode.
- **F-005**: Triggers are code sets (any system), so ICD-10 or SNOMED from the EMR both match.
- **F-006**: Other repos are never edited; reused code goes to `vendor/` with provenance.
- **F-007**: LLM drafts and proposes only; it is the last phase and never a runtime dependency.
- **F-008**: v1 writes nothing to the EMR; output is suggestions, a QuestionnaireResponse and an extracted Bundle file.

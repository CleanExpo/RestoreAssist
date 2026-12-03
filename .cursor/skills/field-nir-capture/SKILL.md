---
name: field-nir-capture
description: >-
  Field UX: claim pathway, drying snapshot, job margin, job hub panels,
  capture/checklist. Use for inspection hub, monitoring, pathway engine UI.
---

# Field & NIR capture (Wave 2)

> **Golden rule:** Pathway and drying APIs return **tenancy-safe** errors via `apiError` — same envelope as the rest of the API. Client fetches use `credentials: "include"`.

## Surfaces

| Feature | API | UI |
|---------|-----|-----|
| Pathway | `GET …/pathway` | `ClaimPathwayPanel` on job hub |
| Drying | `GET …/drying-snapshot` | `DryingSnapshotPanel` |
| Margin | `GET …/job-margin` | `JobMarginPanel` |
| Before you leave | — | `FieldEvidenceChecklistPanel` |
| Handover | `POST …/handover` | `HandoverPackagePanel` |

## Pathway engine

- `lib/services/inspection/pathway-from-inspection.ts` — deterministic checklist by claim type
- No Tailwind **cyan** on new panels — use **emerald** / brand harbour (RA-8464)

## Verify

```bash
npx --no-install vitest run --config config/vitest.config.js \
  lib/services/inspection/__tests__/ \
  app/api/inspections/
```

## Do not

- Invent hazard types on reports beyond prefill rules (see evidence-trust skill).
- Add Lucide beyond baseline — use RAIcon system (`npm run check:no-lucide`).
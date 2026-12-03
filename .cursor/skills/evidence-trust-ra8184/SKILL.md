---
name: evidence-trust-ra8184
description: >-
  Trust layer: claim-type SSOT, field capture timestamps, submission gate,
  manager send gate, workflow init, RA-8184 journey honesty. Use when touching
  evidence, completeness, NIR POST, or report send.
---

# Evidence & trust (Wave 0–1, RA-8184)

> **Golden rule:** Claim meaning flows through **one boundary** — `lib/evidence/claim-type.ts`. Completeness, pathway, insurer profiles, and gates must not re-map claim types ad hoc.

## Core files

| Concern | Location |
|---------|----------|
| Claim type → workflow | `lib/evidence/claim-type.ts`, `ensure-inspection-workflow.ts` |
| Capture time (not sync time) | `lib/evidence/field-capture-time.ts` |
| Submission gate | `lib/evidence/submission-gate.ts`, supplementary counts |
| Manager-only send | `app/api/reports/[id]/send`, `lib/reports/manager-send-gate.ts` |
| Report hazard prefill | `lib/reports/inspection-prefill.ts` — WATER/FIRE/MOULD/STORM only; ODOUR not on report hazard |

## Implementation checklist

1. New NIR POST that stamps claim type → call `ensureInspectionWorkflowFromClaimType`.
2. Photos/moisture/psych → `parseFieldCaptureTime` on write paths.
3. Technicians → **403** on client/insurer report send (manager/owner only).
4. AI pipeline incomplete → honest `processingComplete` + audit warning (no fake complete).
5. Tests: `lib/evidence/__tests__/*`, `wave-program-verify.sh` evidence slice.

## Staging sign-off (manual)

`bash scripts/w1-5-staging-journey.sh` + `WAVE-PILOT-RUNBOOKS.md` § W1-5 (non-production only).

## Verify

```bash
bash scripts/wave-program-verify.sh
# or scoped:
npx --no-install vitest run --config config/vitest.config.js lib/evidence/__tests__
```

## Tracker

`RESTOREASSIST-FULL-FUNCTIONALITY-PROGRAM.md` — Wave 0–1 rows.
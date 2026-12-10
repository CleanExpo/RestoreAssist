---
name: ops-leadership
description: >-
  Operations excellence: completeness inbox stall summary, program-status API,
  audit export, SLO harness, ProgramStatusPanel. Use for /dashboard/operations
  or leadership visibility.
---

# Ops & leadership (Wave 5–6)

> **Golden rule:** Stall metrics must be **org-scoped** when `organizationId` is present — integration failure counts and audit export must not leak cross-tenant aggregates.

## APIs

| Endpoint | Purpose |
|----------|---------|
| `GET /api/operations/completeness-inbox` | Jobs + `summary` (stall, byBlocker, byAge) |
| `GET /api/operations/program-status` | Waves, ops, integration failures, `slo.targets` / `slo.lastRun` |
| `GET /api/operations/audit-export?since=` | Manager CSV (500 rows, rate limited) |

## UI

- `ProgramStatusPanel` on completeness inbox — links to health, sync-errors, audit CSV
- Links from program status to integration health (no stale allowlist orphans)

## Scripts

```bash
bash scripts/wave-5-operations-smoke.sh   # calls wave-program-verify + manual URLs
# Optional local SLO (server up):
SLO_BASE_URL=http://127.0.0.1:3000 npx --no-install tsx scripts/slo-load-harness.ts
```

## Verify

```bash
npx --no-install vitest run --config config/vitest.config.js \
  lib/completeness/__tests__/inbox-stall-summary.test.ts \
  lib/operations/__tests__/
```

## Phil read model

1. `RESTOREASSIST-FULL-FUNCTIONALITY-PROGRAM.md`
2. `GET /api/operations/program-status`
3. `WAVE-PILOT-RUNBOOKS.md` § W5-1
---
name: exports-adjuster-insurer
description: >-
  Machine-readable exports: claims contract, scope adjuster CSV, Guidewire,
  RA-8401 lib/csv. Use when adding download routes or export packages.
---

# Exports — adjuster, insurer, machine-readable

> **Golden rule (RA-8401):** Any file that serves `text/csv` must import `@/lib/csv/csv-cell` (or `cost-library-csv`). Hand-rolled cell quoting is **forbidden** for new routes.

## Contracts

| Export | Owner |
|--------|--------|
| Claims JSON v2 | `lib/export/claims-contract.ts` + drift test |
| Scope adjuster CSV | `lib/export/scope-adjuster-csv.ts`, `GET …/export-scope-csv` |
| Org audit CSV | `lib/operations/audit-export-csv.ts`, `GET /api/operations/audit-export` |
| Scope JSON / Guidewire | existing export modules — do not fork shapes |

## API errors

Use `ApiErrorCode` **`VALIDATION`** (not `VALIDATION_ERROR`) for bad `?since=` etc.

## UI

`DocumentExportPackage` — scope CSV card uses **emerald** accents (no cyan utilities, RA-8464).

## Must pass

```bash
npx --no-install vitest run --config config/vitest.config.js \
  lib/csv/__tests__/csv-writer-allowlist.test.ts \
  lib/export/__tests__/scope-adjuster-csv.test.ts \
  lib/operations/__tests__/audit-export-csv.test.ts \
  lib/export/__tests__/claims-contract.test.ts
```

## Cross-skill

`external-contract-verification` when changing claims JSON schema.
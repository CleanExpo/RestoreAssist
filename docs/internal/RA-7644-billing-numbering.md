# RA-7644 — Per-business invoice and credit-note numbering

## Rules

- **seriesKey** = `organization.ownerId ?? user.id` (not `getOrganizationOwner`).
- **Invoice format:** `INV-0001` (continuous, no fiscal-year reset).
- **Credit note format:** `CN-0001`.
- **Variations:** next invoice allocation + `-V` suffix (e.g. `INV-0003-V`).
- **Uniqueness:** `@@unique([seriesKey, invoiceNumber])` and same for credit notes.
- **Allocation:** `lib/billing/invoice-number.ts` → `INSERT … ON CONFLICT` on `BillingSeriesSequence` inside the issuing transaction.

## Migration M1

`prisma/migrations/20261202120000_ra_7644_billing_series/`

- Additive `seriesKey` columns, backfill, seed counters, replace unique indexes.
- **Production:** merge code only after M1 is on the live migration ledger (per Linear).

## Call sites

- `app/api/invoices/route.ts` (manual create)
- `app/api/inspections/[id]/generate-invoice/route.ts`
- `app/api/invoices/[id]/variations/route.ts`
- `app/api/invoices/credit-notes/route.ts`

## Counter repair

If `(seriesKey, invoiceNumber)` unique violations occur because the counter row
fell behind the ledger (import/restore), `repairBillingSeriesCounters` rescans
max suffixes and is invoked once via `withBillingNumberCollisionRetry`
(`lib/billing/billing-collision-retry.ts`) on every issuance path before a single retry.

## Tenancy (QA hardening)

- Credit notes: list + create use `resolveInvoiceReach` (not creator-only `userId`).
- Variations: GET + POST load parent invoice via `resolveInvoiceReach`.

## Verification

```bash
npx vitest run lib/billing/__tests__/invoice-number.test.ts
npm run test:db -- app/api/invoices/__tests__/invoice-number-two-tenants.integration.test.ts
npm run test:db -- app/api/invoices/__tests__/invoice-number-concurrent.integration.test.ts
```
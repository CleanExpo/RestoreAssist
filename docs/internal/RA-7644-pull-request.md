## Summary

- Per-business invoice and credit-note numbering (`INV-0001` / `CN-0001`) keyed by `seriesKey` (`organization.ownerId ?? user.id`).
- Migration **M1:** `prisma/migrations/20261202120000_ra_7644_billing_series/`
- All issuance paths use `lib/billing/invoice-number.ts`; **P2002** counter repair via `lib/billing/billing-collision-retry.ts`.
- CI: `.github/workflows/ra-7644-billing-gates.yml` (unit + Postgres integration).

## Linear

https://linear.app/unite-group/issue/RA-7644

## Commits

- `bf5d576cd` — feat(RA-7644): per-business invoice and credit-note numbering
- `8fb3f6674` — fix(RA-7644): retry all invoice issuance paths on number collision

## Release gate (required)

**Do not merge until M1 is on the production migration ledger** (per issue). Coordinate with release ops.

## Test plan

- [ ] `npx vitest run lib/billing/__tests__/invoice-number.test.ts`
- [ ] `npm run test:db -- app/api/invoices/__tests__/invoice-number-two-tenants.integration.test.ts`
- [ ] `npm run test:db -- app/api/invoices/__tests__/invoice-number-concurrent.integration.test.ts`
- [ ] Staging: two businesses each create `INV-0001`; manager in org A gets `INV-0002`; variation `*-V`; credit note `CN-0001`
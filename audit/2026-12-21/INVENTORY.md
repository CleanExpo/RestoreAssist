# Inventory: RestoreAssist (21/12/2026)

The full inventory already exists and is not repeated here:

- `docs/journeys/inventory.json` (PR #2958): every page, API route, form, role and integration the code shows.
- `audit/restoreassist/2026-12-21/inventory.csv` (PR #2957): 857 items, 212 pages, 608 API routes
  (33 cron, 13 webhook), 6 roles, 4 plans, 9 add-ons, 18 integrations.

## Roles used in this matrix

| Role | Who | Local status |
|---|---|---|
| visitor | not signed in | runnable |
| owner | business ADMIN on a licence | blocked: needs the migrated walk database |
| technician | USER invited by the owner; sees scope, never prices | blocked: same |
| client | the restorer's customer, holding a token link (sign, capture, invoice, portal) or an invite | malformed and outage cases runnable; real tokens blocked |

## Outside services touched by the journeys

| Service | Journeys | Local status |
|---|---|---|
| PostgreSQL (Supabase in production) | all signed-in journeys | unavailable on purpose in this run (outage case) |
| Stripe (subscriptions, add-ons, Connect invoice payments) | J7, J8, J9 | test keys not set locally |
| Mailtrap (welcome, invoice email) | J1, J7 | not set locally |
| Upstash rate limiter | token links | not set locally: limiters that fail closed answer 429 |
| Google and Apple sign-in | J2 | not set locally |

## Items found in this run

| Item | State | Note |
|---|---|---|
| `app/capture/[token]/page.tsx` | fixed | UNI-4168 |
| `app/invoices/public/[token]/page.tsx` | fixed | UNI-4169 |
| `lib/observability.ts` | warning | `process.on` in the Edge instrumentation bundle; Next.js logs "Ecmascript file had an error" on every request in dev. Pages still render. P3, not ticketed separately: recorded here and in UNI-4167. |

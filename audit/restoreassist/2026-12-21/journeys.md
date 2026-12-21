# Journeys, RestoreAssist (round 1 map)

Ten journeys, revenue first. Each lists steps, the role at each step, and the data written
and read at each handoff. File paths are where the handoff lives in code (commit `fea8e651`).
The ten job-flow steps in `.claude/JOB-FLOW-WALK.md` (Linear RA-8485) are referenced as `JF1`–`JF10`.

---

## J1. Visitor → sign-up (email) → trial → dashboard

```mermaid
flowchart LR
  V[Visitor /] --> P[/pricing] --> S[/signup form]
  S -->|POST /api/auth/register| U[(User: ADMIN, TRIAL, creditsRemaining, trialEndsAt)]
  U --> O[(Organization + membership)]
  U -.fire-and-forget.-> E[Welcome email via Mailtrap]
  U --> L[/login → session JWT] --> D[/dashboard or /onboarding]
```

| Step | Role | Writes | Reads / consumer |
|---|---|---|---|
| Pricing and sign-up copy | visitor | – | `PRICING_CONFIG` (`lib/pricing.ts`) |
| Register | visitor | `User` (role ADMIN, status TRIAL, `creditsRemaining`, `quickFillCreditsRemaining`, `trialEndsAt`), `Organization`, membership, audit rows | `app/api/auth/register/route.ts` |
| Welcome email | system | `EmailLog`/queue | `sendWelcomeEmail` (async, `.catch` logged) |
| First sign-in | ADMIN | JWT with `subscriptionStatus`, `trialEndsAt` | `lib/auth.ts` |
| Before: email unique, password ≥ 12 chars, terms ticked. After: trial counters visible on dashboard; welcome email received. |

## J2. Sign-up parity (Google web, Apple/Google native, profile fallback)

Four writers must grant the same trial: `register`, `google-signin`, `native-token-exchange`,
`user/profile`, plus `lib/auth.ts` (two branches). All read `PRICING_CONFIG.free`.
Consumer: `lib/report-limits.ts`, trial banners, `cron/trial-reminders`.

## J3. First job (JF2, JF3)

```mermaid
flowchart LR
  A[Office: new job / inspection] -->|POST /api/inspections| I[(Inspection / job)]
  I --> B[Book inspection + notes] --> T[Allocate technician USER]
  T --> N[Technician sees job, scope only, no prices]
```

Handoff: `Inspection` row → technician list (`/dashboard/...`), price visibility gated by
`assertMoneyViewer`. Before: the technician has their own login (invite, J10); whether a
paid Field Technician Seat is needed at this point is UNVERIFIED this round.

## J4. Site capture and readings (JF4–JF6, JF9)

Technician on site: authority form (`/sign/<token>` for the client signature), arrival,
front photo, room by room (`SketchRoom` keyed by `fabricObjectId`), moisture readings,
photos of meter screens, contents inventory, consumables, time on site. Remote capture:
`/capture/<token>`. Writes: `MoistureReading`, evidence files (C2PA-style manifest, rule 21),
`ProgressTransition`. Consumers: report generator, scope, invoice line items, PDF.
Risk handoff: deleting a `SketchRoom` silently nulls evidence links (CLAUDE.md).

## J5. Report and PDF (JF7)

```mermaid
flowchart LR
  R[Office builds report] -->|AI draft| G{Subscription gate TRIAL/ACTIVE}
  G -->|TRIAL| C[(creditsRemaining -1, atomic updateMany)]
  G -->|ACTIVE| M[(monthlyReportsUsed +1)]
  C & M --> RP[(Report)] --> PDF[/api/reports/id PDF] --> Portal[/portal/<token> client view]
```

Consumers of `creditsRemaining`: report generation (`lib/report-limits.ts`), AI client summary
(`app/api/reports/[id]/client-summary`), AI lifecycle drafts (`lib/ai/lifecycle/_shared.ts`),
bulk operations, `/api/credits/use`.

## J6. Scope → estimate → invoice (JF8)

`Scope` (unique per report) → `Estimate` (approved on a screen, RA-8809) →
`POST /api/inspections/[id]/generate-invoice` → `Invoice` with GST from `lib/gst-rules.ts`
(AU 10%, NZ 15%). Prices hidden from technicians (`assertMoneyViewer`).

## J7. Invoice sent → client pays → paid → close-out (JF8, JF10)

```mermaid
flowchart LR
  I[(Invoice DRAFT)] -->|POST /invoices/id/send| M[Mailtrap email with public link]
  M --> P[/invoices/public/<token>]
  P -->|Pay online| SC[Stripe Checkout on firm's connected account]
  SC -->|webhook /api/webhooks/stripe-connect| PAID[(Invoice PAID + payment row)]
  I -->|Manual: POST /invoices/id/payments| PAID
  X[Xero payment sync cron] --> PAID
  PAID --> CJ[CloseJobPrompt: job archived]
```

Before close-out: `CloseJobPrompt` requires the invoice to be PAID.
Manual payment recording requires the Payments add-on (A$11/month) today.

## J8. Licence: trial → A$99 subscription → renewals → lapse

```mermaid
flowchart LR
  T[TRIAL] -->|POST /api/create-checkout-session| SCO[Stripe Checkout]
  SCO -->|checkout.session.completed / subscription.created| A[(ACTIVE, subscriptionId, plan)]
  A -->|invoice.payment_succeeded| R[(lastBillingDate, nextBillingDate)]
  A -->|invoice.payment_failed| PD[PAST_DUE → AI calls 402]
  A -->|subscription.deleted| CX[CANCELED]
  T -->|trialEndsAt passed| EX[EXPIRED → paywall /subscribe]
```

Return pages: `/dashboard/success` (subscription, add-ons, lifetime). Crons: `trial-reminders`,
`winback`, `retry-failed-webhooks`. Scheduler: GitHub `cron-production.yml`
plus the app's own five-minute scheduler (D-033); all 32 cron routes are listed in
`lib/cron/production-schedule.ts` (checked): 9 run in production, 23 are excluded. `reconcile-stripe` is excluded, so no
daily job corrects a licence when a Stripe webhook is missed.

## J9. Add-on purchase → entitlement → feature unlocked

`/api/addons/checkout` → Stripe → webhook toggles `FeatureEntitlement` →
`requireAddon(userId, SKU)` gates the feature (402 `ADDON_REQUIRED` when absent).
Nine add-ons in `lib/billing/addon-registry.ts`; one (Floor Plan Underlay) not on sale.

## J10. Token-gated routes (safety)

| Route | Who holds the token | Writes | Must be true |
|---|---|---|---|
| `/sign/<token>` | client signing an authority form | signature, attestation | noindex; expired or used token refused |
| `/capture/<token>` | remote site capture | evidence | noindex; uploads magic-byte checked (rule 11) |
| `/invite/<token>` | new team member | membership, seat | noindex; one use |
| `/invoices/public/<token>` | firm's client | payment via Stripe Connect | noindex; token rotatable; bad token shows an error |
| `/portal/<token>`, `/portal/insurer/<token>` | client or insurer | approvals | noindex; scoped to one job |

All five have a `layout.tsx` with `robots: { index: false }` (static check), and live
`robots.txt` does not `Disallow` them (observed 21/12/2026).

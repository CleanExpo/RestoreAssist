# Defects, round 1 (lane A)

Code: `main` @ `fea8e651`, which is what production reports as `deploymentSha`.
Severity: P0 = money or data loss now; P1 = revenue journey broken, a founder ruling not
implemented, or a security control missing; P2 = trust or friction with a workaround;
P3 = tidy-up. No code was changed this round except the D-11 doc line.

| ID | Sev | Linear-ready title | Journey |
|---|---|---|---|
| D-01 | P1 | Trial grants 50 report credits; founder ruling says 10 | J1, J2 |
| D-02 | P1 | Base licence cannot mark an invoice paid or close a job without the A$11 Payments add-on | J7 (JF10) |
| D-03 | P1 | Production-only safety guards key on `VERCEL_ENV`, which DigitalOcean never sets | J10 |
| D-06 | P1 | Customer pages cite "IICRC S500:2021" against two founder rulings | J1 |
| D-04 | P2 | Trial report credits are spent by AI client summaries and lifecycle drafts | J5 |
| D-05 | P2 | Invoice email can carry a public link whose token was never saved | J7 |
| D-07 | P2 | Paid "Job file audit" offer has no way in: no link, not in sitemap | revenue |
| D-10 | P2 | No New Zealand path on pricing or sign-up | J1 |
| D-08 | P3 | `/billing/success` is an orphan duplicate of `/dashboard/success` | J8 |
| D-09 | P3 | RestoreAssist's sales chatbot shows on a restorer's client invoice page | J7, J10 |
| D-11 | P3 | RULES.md rule 8 named a `LIFETIME` status that does not exist (fixed in this PR) | docs |

---

## D-01 (P1) Trial grants 50 report credits; founder ruling says 10

- **Ruling:** "the free trial gives 10 report credits" (Phill, 17/12/2026). Source: the
  founder's saved memory, not a repo file. `docs/architecture/RESTOREASSIST-DECISIONS.md` was
  not checked for it this round; lane B or the founder should confirm the ruling still stands.
- **Code:** `lib/pricing.ts:10` `PLAN_REPORT_ALLOWANCE = 50`, used as
  `PRICING_CONFIG.free.trialReportCredits`, which all signup writers grant
  (`app/api/auth/register/route.ts:228`, `google-signin`, `native-token-exchange`, `user/profile`, `lib/auth.ts:456`).
- **Live:** `/pricing` and `/signup` say "50 report credits" (evidence/prod-pricing-1440.jpg, prod-signup-768.jpg).
- **Repro:** open https://restoreassist.app/signup; read the subtitle.
- **Fix (round 2, tests first):** split the trial grant from the paid monthly allowance (they
  share one constant on purpose today, RA-7714); update `lib/__tests__/pricing-integrity.test.ts`
  first; pricing copy follows automatically. Existing trial users keep what they were given.

## D-02 (P1) Base licence cannot mark an invoice paid or close a job without the Payments add-on

- **Ruling:** "every licence can mark invoices paid without the Payments add-on" (Phill, 17/12/2026, founder memory).
- **Code:** `app/api/invoices/[id]/payments/route.ts:51` `requireAddon(userId, PAYMENTS_SKU)` returns 402
  `ADDON_REQUIRED`. `components/inspection/CloseJobPrompt.tsx:371` requires "Invoice must be marked PAID"
  to close a job. No other route sets an invoice to PAID except Stripe Connect payment and the
  Xero/QBO/MYOB payment sync crons (both need paid add-ons or a connected Stripe account).
- **Effect:** a business on the A$99 licence that is paid by bank transfer cannot finish JF10
  (close-out) without buying a second product. Live `/pricing` sells "Payments Collection:
  record client payments against invoices via bank deposit, A$11 per month".
- **Repro (needs local walk DB):** as ADMIN on an ACTIVE licence with no add-ons, open a SENT
  invoice, record a bank payment → 402.
- **Fix:** let every licence record a manual payment; keep the add-on for whatever it adds
  beyond that (decide with Phill what that is, or retire it). Regression test: manual payment on a
  no-add-on ACTIVE workspace returns 201 and the job can close.

## D-03 (P1) Production-only guards key on `VERCEL_ENV`; production is DigitalOcean

- **Code:** `app/api/test/_helpers.ts:94` (`testHelpersBlocked`, which guards `sign-in-as`,
  `sign-in-google-as`, `seed-*`), `app/api/test/seed-trial-user/route.ts:28`,
  `lib/integrations/dev-mode.ts:14` (refuses `INTEGRATION_DEV_MODE` in production; that mode
  swaps in mock OAuth and bypasses subscription checks). Each treats production as
  `VERCEL_ENV === "production"`.
- **Production:** `.do/app.yaml` (DigitalOcean, `NODE_ENV=production`) sets no `VERCEL_ENV`.
  The RA-6940 invariant "forging a session on the real production app needs TWO env
  misconfigurations" is therefore one: `ALLOW_TEST_HELPERS=true` alone enables session forging,
  and `INTEGRATION_DEV_MODE=true` alone enables mock OAuth in production.
- **Today:** neither flag is in `.do/app.yaml`, but the live environment's variables were not
  read (owner-only). Whether either flag is on in production, or was ever used, is UNVERIFIED. `lib/stripe.ts` and
  `lib/credential-vault.ts` fall back to `NODE_ENV` and are not affected.
- **Fix:** one `isProductionDeployment()` helper (true on DigitalOcean production by an explicit
  `DEPLOY_ENV=production` or the `restoreassist.app` host), used by all four guards; a guard test
  that fails if any file compares `VERCEL_ENV` to `"production"` on its own.

## D-06 (P1) Customer pages cite "IICRC S500:2021"

- **Rulings:** AGENTS.md (14/12/2026): never S500:2021; RA-8844 (03/12/2026): no IICRC name on
  customer surfaces until Phill rules. Founder memory (17/12/2026) records a later ruling that
  customer screens may name "AS-IICRC S500:2025". Either way, 2021 on a customer page is wrong.
- **Live:** `/pricing` shows "Reports structured on IICRC S500:2021 sections" and
  "IICRC S500:2021 section structure" (snapshot 21/12/2026).
- **Code:** `lib/pricing.ts:81,126`, `components/pricing/TierComparison.tsx:204,207`,
  `app/solutions/page.tsx:47`, `app/compliance/page.tsx:134,298`; 139 non-test source files contain
  `S500:2021` (some are internal and may be allowed).
- **Fix:** Phill confirms which ruling applies to customer pages; then either
  remove the reference or use the citation the ruling allows, and add a guard test over customer-facing files.
  `standardCite("S500")` returns `S500:2021` today, so using it alone would keep the wrong year.

## D-04 (P2) Trial report credits are spent by non-report AI actions

- `app/api/reports/[id]/client-summary/route.ts:181-186` and `lib/ai/lifecycle/_shared.ts:124-129`
  decrement `creditsRemaining` (the "report credits" the trial promises) for a client summary or a
  lifecycle draft. A trial user can see fewer reports than advertised. When credits hit zero the
  lifecycle path silently returns a template draft (`source: "fallback"`).
- **Fix:** decide with Phill whether these actions cost a report credit; if not, stop charging
  them or give them their own counter. UNVERIFIED: whether the UI tells the user a fallback ran.

## D-05 (P2) Invoice email can carry a token that was never saved

- `app/api/invoices/[id]/send/route.ts`: a new `publicToken` is minted (line ~120), emailed
  (line ~151), and only then written in `prisma.$transaction` (line ~178). If the write fails the
  client already holds a link to "Invoice not found", and a retry mints a different token.
- **Fix:** persist the token first (or reuse it on retry), then send. Test: make the transaction
  throw after send; the emailed token must resolve.

## D-07 (P2) "Job file audit" paid offer is orphaned

- `app/job-file-audit/page.tsx` sells a one-off Stripe payment
  (`app/api/revenue/job-file-audit/checkout/route.ts`, `mode: "payment"`); nothing in `app/`,
  `components/`, `lib/` links to `/job-file-audit` and `app/sitemap.ts` omits it.
- **Fix:** Phill decides: link it (pricing/footer/sitemap) or retire it.

## D-10 (P2) No New Zealand path on pricing or sign-up

- Founder rule (19/12/2026, memory): every product is AU and NZ with a toggle for NZ users.
  Live `/pricing` and `/signup` show AUD, "incl. GST" only; no NZ switch seen at 1440 or 768.
  `lib/gst-rules.ts` supports NZ 15% for invoices. UNVERIFIED: whether the app sets NZ after sign-up.

## D-08 (P3) `/billing/success` orphan

- No checkout `success_url` or link targets it; every checkout returns to `/dashboard/success`
  (`lib/billing/checkout-return.ts:74,85`). Retire it or redirect it.

## D-09 (P3) Sales chatbot on a client's invoice page

- Live `/invoices/public/<bad-token>` renders the "Open Margot" sales assistant
  (evidence/prod-invoice-public-invalid-token-500.jpg). On a real invoice, the restorer's own
  customer is shown RestoreAssist's marketing bot. Hide it on the five token routes.

## D-11 (P3) RULES.md rule 8 drift (fixed here)

- Said the allowlist is `["TRIAL","ACTIVE","LIFETIME"]`; code (`lib/billing/subscription-gate.ts:24`)
  is `["TRIAL","ACTIVE"]` and `LIFETIME` is not an enum value. Doc line corrected in this PR.

## Checked and found sound (static unless stated)

- All 32 cron routes are accounted for in `lib/cron/production-schedule.ts`: 9 run in production and 23 are excluded,
  each with a reason. `reconcile-stripe` is one of the excluded.
- Five token routes serve `noindex` from their layouts; live `robots.txt` does not Disallow them (observed).
- Bad public-invoice token shows a clear error (observed live).
- All four signup writers grant the same trial from one constant (J2).
- Atomic credit deduction uses `updateMany` with `gte: 1` (rule 9) in every site found.
- Invoice email escapes HTML (`lib/invoices/email-templates.ts`).
- Stripe Connect invoice payments are matched by `invoiceId` metadata and account ownership.

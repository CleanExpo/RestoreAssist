# RestoreAssist: founder scorecard, round 1 (21/12/2026)

**In one line:** the live site is running today's code and the public pages work, but no
customer journey is proven end to end yet, and four things break your own rulings or a
safety rule.

## Numbers

| Measure | Target | Actual |
|---|---|---|
| Journeys inventoried | all | **10** (sign-up, sign-up parity, first job, site capture, report/PDF, scope→invoice, invoice→paid→close, licence, add-ons, token links) |
| Journeys LIVE AND PROVEN (both lanes) | 10 | **0** (lane B not run yet) |
| Items inventoried | all | **857**: 212 pages, 608 API routes (incl. 33 cron, 13 webhook), 6 roles, 4 plans, 9 add-ons, 18 integrations |
| Items with live evidence this round | – | **4** working (3 of them render or error-path only), **2** orphaned confirmed + 2 suspected, **2** broken |
| Coverage-matrix rows | – | **50**: 17 pass, 5 fail, 11 need your GO, 16 not run, 1 unverifiable here |
| Production = main HEAD | yes | **yes** (`fea8e651`, /api/health, 21/12/2026) |
| Defects open | 0 P0/P1 | **0 P0 · 4 P1 · 4 P2 · 3 P3** (1 P3 fixed in this PR) |

## Why journeys are unproven

| Reason | Journeys |
|---|---|
| Needs your GO (creates a real account, sends email, or charges money) | J1, J7, J8, J9 |
| Needs a local walk database with signed-in roles (round 2) | J3, J4, J5, J6 |
| Proven by code reading only (not enough for PROVEN) | J2, J10 |
| Phone width (390 px) could not be opened from this sandbox | all public pages |

## Top 5 revenue risks

1. **Trial gives 50 report credits, not 10** (D-01). Live on /pricing and /signup.
2. **A A$99 customer paid by bank transfer cannot mark the invoice paid or close the job** without buying the A$11 Payments add-on (D-02). Your 17/12 ruling says every licence can.
3. **Customer pages still say "IICRC S500:2021"** (D-06), against your 14/12 ruling.
4. **Test-only "sign in as anyone" routes rely on one switch in production**, because the second safety check looks for Vercel and the app runs on DigitalOcean (D-03). Whether it is switched on in production is UNVERIFIED.
5. **Trial credits get eaten by AI summaries and drafts**, not just reports (D-04), so a trial user sees fewer reports than promised.

## What needs your GO

1. **Rule on two conflicts** (one answer each):
   - Trial credits: confirm 10 (then we change code and copy).
   - Customer pages: may they name "AS-IICRC S500:2025", or no IICRC name at all (RA-8844)?
2. **Rule on the Payments add-on:** free manual "mark paid" for every licence; what, if anything, the A$11 add-on keeps.
3. **Production test journeys** in `needs-go/revenue-journeys.prod.spec.ts`, each with its own switch:
   - create one controlled test account (sends one welcome email to a test inbox),
   - one A$99 subscription (real charge, or a Stripe test-mode deployment you name),
   - one invoice sent to a test inbox and marked paid.
4. **Merge** of this audit PR (docs only plus one RULES.md line) after lane B has reported.

## Next round

Round 2 builds the four P1 fixes tests-first, and walks J3–J6 on a local walk database.
Lane B (Cursor) re-tests from a fresh clone using the inventory and journeys only.

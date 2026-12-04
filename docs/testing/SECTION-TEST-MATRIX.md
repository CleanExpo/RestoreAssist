# RestoreAssist section test matrix

This file answers one question for every section of the app: which test proves it works,
for each of six kinds of test. A cell names a real test file, or says `N/A:` with the
reason the kind does not apply. Nothing else is allowed in a cell.

`node scripts/test-programme/check-matrix.mjs` checks this file. It fails when a section has
no row, a cell is empty, an `N/A:` has no reason, or a named path is not a test file inside the
repository that declares an active test (stress cells may name the stress runner). It also fails
when a results row names no known section, has a count that is not a whole number or counts that
do not add up, or when a section has no results row in which a test ran. It does not prove that a
pipeline runs a named file or that the test passes: the results table and CI do that.
`--self-test` proves the checker can fail.

## The sections

The sections, the rule that sorts a test file into a section, and each section's load
scenario all live in one place: `scripts/test-programme/sections.mjs`. They are listed by
priority: the sections paying clients use most come first.

## The six kinds of test

| Kind | What it proves |
|---|---|
| stress | The section's main endpoints under concurrent load: a stated load, a pass threshold and a measured result. |
| capability | Each function and route handler of the section does what it says (vitest unit and integration tests). |
| product | The feature works end to end in the running app with a real database (Playwright against a booted server). |
| packages | The right plan or add-on package unlocks the section and the wrong one keeps it locked. |
| systems | The section holds up against the systems around it: sign-in, tenant isolation, database, webhooks, crons. |
| walkthrough | A named persona drives the real rendered app in a browser through the section. |

Personas: Olivia (owner, `e2e/walkthrough/owner.spec.ts` steps O1-O14), Tom (technician on a
phone, `e2e/walkthrough/technician.spec.ts` T1-T14), Claire (portal client on a phone,
`e2e/walkthrough/client.spec.ts` C1-C11), Mia Nguyen (office manager with no billing rights,
`e2e/programme/staff-no-billing.spec.ts`) and Dana Whitfield (owner of a fresh business,
`e2e/programme/addon-packages.spec.ts`).

## Where each test runs

- capability: every pull request (vitest).
- product, systems, packages and Mia's walkthrough: `.github/workflows/sketch-e2e.yml`, which
  boots the app on a disposable database.
- Olivia, Tom and Claire: by hand against a local server only
  (`e2e/walkthrough/walkthrough.config.ts` refuses any other address). No pipeline boots one.
- stress: by hand against a local server only. `scripts/test-programme/stress.mjs` refuses
  `restoreassist.app` and every host other than localhost, 127.0.0.1 and [::1]. Its own
  self-tests (`scripts/test-programme/__tests__/stress.test.mjs`) run on every pull request.

## Matrix

<!-- matrix:start -->
| Section | stress | capability | product | packages | systems | walkthrough |
|---|---|---|---|---|---|---|
| `inspections` Inspections and field capture | `scripts/test-programme/stress.mjs` (job list, one job, its photos) | `lib/services/ai/__tests__/voice-to-fields.test.ts`, `app/api/inspections/[id]/__tests__/field-data-write-gate.test.ts` | `e2e/offline-moisture-sync.spec.ts`, `e2e/room-observations.spec.ts`, `e2e/job-close-preconditions.spec.ts` | N/A: no add-on gates field capture; the plan paywall that locks the whole dashboard is checked in the billing row | `e2e/programme/section-systems.spec.ts`, `e2e/security.spec.ts` | `e2e/walkthrough/technician.spec.ts` (Tom, T1-T14) |
| `reports` Reports and restoration documents | `scripts/test-programme/stress.mjs` (report list, restoration documents) | `lib/reports/__tests__/stored-equipment-one-reader.test.ts`, `lib/report-experience/__tests__/snapshot.test.ts` | `e2e/third-party-report.spec.ts`, `e2e/nir-routes-regression.spec.ts` | `e2e/billing/credit-exhaust.spec.ts` (report credits run out, upgrade offered) | `e2e/programme/section-systems.spec.ts` | `e2e/walkthrough/technician.spec.ts` (Tom, T14 report PDF) and `e2e/walkthrough/client.spec.ts` (Claire, C6) |
| `sketch` Sketch and floor plans | `scripts/test-programme/stress.mjs` (a job's sketches) | `lib/sketch/__tests__/clean-sketch-svg-scene.test.ts`, `lib/sketch/__tests__/ra8237-calibrated-measurement.test.ts` | `e2e/sketch-api.spec.ts`, `e2e/inspection-floor-plan-flow.spec.ts`, `e2e/sketch-chrome-1280.spec.ts` | `app/api/properties/scrape/__tests__/entitlement-gate.test.ts` (Floor Plan Underlay add-on) | `e2e/programme/section-systems.spec.ts` | `e2e/walkthrough/technician.spec.ts` (Tom, T8) |
| `clients-claims` Clients, claims and CRM | `scripts/test-programme/stress.mjs` (client list, claim analyses) | `lib/claim-intelligence/__tests__/compose-pathway.test.ts`, `lib/restoration/__tests__/claim-recommendations.test.ts` | `e2e/crm-health.spec.ts`, `e2e/v1-reference-claim.spec.ts` | N/A: no add-on gates the client list or claims; the Service CRM connection is checked in the integrations row | `e2e/programme/section-systems.spec.ts`, `e2e/security.spec.ts` | `e2e/walkthrough/owner.spec.ts` (Olivia, O11) |
| `money` Estimates, scopes, invoices and payments | `scripts/test-programme/stress.mjs` (invoice list, estimate list) | `app/api/inspections/__tests__/technician-no-money.test.ts`, `app/api/pricing-config/__tests__/range-refusal.ra8281.test.ts` | `e2e/nz-org-gst.spec.ts` | `app/api/billing/connect/onboard/__tests__/route.test.ts`, `app/api/invoices/[id]/checkout/__tests__/connect-gating.test.ts` (Payments add-on) | `e2e/programme/section-systems.spec.ts` | `e2e/walkthrough/client.spec.ts` (Claire, C11 public invoice link) |
| `dashboard` Dashboard home, navigation, search and help | `scripts/test-programme/stress.mjs` (home counts, notifications) | `app/dashboard/__tests__/page.resource-errors.test.tsx`, `app/dashboard/__tests__/platform-layout-gates.test.tsx` | `e2e/dashboard-connected-journey.spec.ts`, `e2e/navigation.spec.ts`, `e2e/help/search-cmd-k.spec.ts` | N/A: the dashboard itself is the plan, not an add-on; its paywall is checked in the billing row | `e2e/programme/section-systems.spec.ts` | `e2e/walkthrough/owner.spec.ts` (Olivia, O13 every dashboard page) |
| `auth` Sign-in, sign-up and accounts | `scripts/test-programme/stress.mjs` (login page, session) | `lib/auth/__tests__/assert-tenancy.test.ts`, `lib/__tests__/admin-auth.test.ts` | `e2e/login-callback-url.spec.ts`, `e2e/account-deletion.spec.ts` | N/A: signing in and signing up come before any plan or add-on exists | `e2e/programme/section-systems.spec.ts`, `e2e/security.spec.ts` | `e2e/walkthrough/owner.spec.ts` (Olivia, O2 sign-up) and `e2e/walkthrough/technician.spec.ts` (Tom, T1) |
| `setup` Setup wizard and onboarding | `scripts/test-programme/stress.mjs` (setup state, onboarding status) | `lib/__tests__/middleware-setup-gate.test.ts`, `components/setup/__tests__/SetupShell.test.tsx` | `e2e/setup-resume.spec.ts`, `e2e/setup-technician-gate.spec.ts` | N/A: the setup wizard runs during the trial for every new business, before any purchase | `e2e/programme/section-systems.spec.ts` | `e2e/walkthrough/owner.spec.ts` (Olivia, O3) |
| `team` Team, seats and roles | `scripts/test-programme/stress.mjs` (members, invites) | `app/api/team/training-records/__tests__/route.test.ts`, `app/api/invites/[token]/__tests__/route-extended.test.ts` | `e2e/invite-tech-happy-path.spec.ts`, `e2e/invite-tech-expired.spec.ts` | `app/api/addons/checkout/__tests__/technician-seats-checkout.test.ts` (Technician Seats add-on) | `e2e/programme/section-systems.spec.ts`, `e2e/programme/staff-no-billing.spec.ts` | `e2e/programme/staff-no-billing.spec.ts` (Mia) and `e2e/walkthrough/owner.spec.ts` (Olivia, O10) |
| `billing` Billing, plans and subscription | `scripts/test-programme/stress.mjs` (subscription, trial status) | `lib/billing/__tests__/founding-trial-grant.test.ts`, `lib/__tests__/stripe-mode-guard.test.ts` | `e2e/billing/trial-expired-soft-gate.spec.ts`, `e2e/stripe-payment-intent-webhook.spec.ts`, `e2e/billing/webhook-race.spec.ts` | `e2e/programme/addon-packages.spec.ts` (cancelled and past-due plans are sent to the upgrade page; active is not) | `e2e/programme/section-systems.spec.ts`, `e2e/programme/staff-no-billing.spec.ts` | `e2e/programme/staff-no-billing.spec.ts` (Mia is refused) and `e2e/walkthrough/owner.spec.ts` (Olivia, O5 and O12) |
| `addons` Add-on packages | `scripts/test-programme/stress.mjs` (catalogue, purchases) | `app/api/addons/checkout/__tests__/technician-seats-checkout.test.ts`, `lib/entitlements/__tests__/require-addon.test.ts` | `e2e/programme/addon-packages.spec.ts` | `e2e/programme/addon-packages.spec.ts`, `lib/entitlements/__tests__/require-addon.test.ts` | `e2e/programme/section-systems.spec.ts` | `e2e/walkthrough/owner.spec.ts` (Olivia, O4 and O6) and `e2e/programme/staff-no-billing.spec.ts` (Mia) |
| `portal` Client portal | `scripts/test-programme/stress.mjs` (portal login page, token lookup and its rate limit) | `lib/portal/__tests__/recovery-paths.test.ts`, `app/portal/[token]/__tests__/page.test.tsx` | `e2e/walkthrough/client.spec.ts` (local run; no pipeline boots a server for it) | `app/portal/__tests__/learn-invited-member-entitlement.test.ts`, `lib/billing/__tests__/client-comms-addon.test.ts` (Client Education and Client Comms add-ons) | `e2e/programme/section-systems.spec.ts` | `e2e/walkthrough/client.spec.ts` (Claire, C1-C11) |
| `ios-shell` iOS and Android app shell | `scripts/test-programme/stress.mjs` (first screen with the shell's user-agent) | `components/capacitor/__tests__/shell-detection-wiring.test.ts`, `app/api/auth/native-token-exchange/__tests__/route.test.ts` | `e2e/ios-billing-gates.spec.ts` | `e2e/ios-billing-gates.spec.ts` (the shell hides purchase paths) | `e2e/programme/section-systems.spec.ts` | N/A: the native shell needs a device or simulator build, which no browser persona can drive; its web behaviour is covered by the product and systems tests |
| `ai` Margot assistant, AI and voice | `scripts/test-programme/stress.mjs` (co-pilot sessions and their rate limit; Margot refuses an owner) | `lib/interview/__tests__/question-templates.test.ts`, `lib/interview/__tests__/question-generation-engine.test.ts` | `e2e/walkthrough/technician.spec.ts` (Tom, T9 voice note and T10 AI classification; local run) | `app/api/live-teacher/__tests__/routes.test.ts`, `app/api/elevenlabs/sfx/__tests__/route.test.ts` (AI Co-pilot and Voice add-ons) | `e2e/programme/section-systems.spec.ts` | `e2e/walkthrough/technician.spec.ts` (Tom, T9 and T10) |
| `integrations` Integrations (Xero, Ascora, storage, NRPG) | `scripts/test-programme/stress.mjs` (integration list, health) | `lib/integrations/__tests__/webhook-event-types.test.ts`, `lib/integrations/__tests__/xero-base-entitlement.test.ts` | `e2e/storage-restore.spec.ts`, `e2e/dr-nrpg-inbound-job.spec.ts` | `e2e/programme/addon-packages.spec.ts` (Service CRM on Ascora and DR-NRPG), `app/api/addons/checkout/__tests__/bookkeeping-checkout.test.ts` | `e2e/programme/section-systems.spec.ts`, `e2e/billing/webhook-race.spec.ts` | `e2e/walkthrough/owner.spec.ts` (Olivia, O9 every settings page) |
| `compliance` Compliance, WHS and forms | `scripts/test-programme/stress.mjs` (WHS, form templates) | `lib/authority-to-work/__tests__/plan.test.ts`, `lib/swms/__tests__/activity-templates.test.ts` | `e2e/walkthrough/client.spec.ts` (Claire, C3 signs the authority form; local run) | N/A: WHS records, forms and the authority form are part of every plan; no add-on gates them | `e2e/programme/section-systems.spec.ts` | `e2e/walkthrough/client.spec.ts` (Claire, C3) and `e2e/walkthrough/technician.spec.ts` (Tom, T11 signature) |
| `admin-ops` Admin, operations, analytics and health | `scripts/test-programme/stress.mjs` (health and its rate limit, completeness inbox) | `app/api/cron/cron-watchdog/__tests__/coverage.test.ts`, `lib/pulse/__tests__/opt-out.test.ts` | `e2e/health.spec.ts`, `e2e/warehouse.spec.ts`, `e2e/workshop.spec.ts`, `e2e/procurement.spec.ts` | N/A: admin and operations pages are staff tools, not sold as a package | `e2e/programme/section-systems.spec.ts`, `app/api/cron/cron-watchdog/__tests__/coverage.test.ts` | `e2e/walkthrough/owner.spec.ts` (Olivia, O14 admin pages show no other business's data) |
| `public-site` Public website and pricing | `scripts/test-programme/stress.mjs` (home page, pricing) | `lib/email/__tests__/marketing-opt-out.test.ts`, `tests/unit/public-contrast.ra8549.test.ts` | `e2e/public-phone-overflow.spec.ts`, `e2e/signup-pricing-honesty.spec.ts` | N/A: the public site is open to everyone and sells the plans; nothing on it is gated | `e2e/programme/section-systems.spec.ts` | `e2e/walkthrough/owner.spec.ts` (Olivia, O1 public site and pricing) |
<!-- matrix:end -->

## Results

Measured on 29/11/2026 on one machine: a local production build on port 3100 for the stress
test and the three-persona walkthrough, and `next dev` on port 3200 for the Playwright programme
specs, both on a disposable local database with no Stripe, Cloudinary, email or AI keys.
These are local results. They are not CI results.

The app code measured was `main` at `60185ae16`. Pull requests 2726, 2732, 2733, 2734, 2735 and
2736 reached `main` after that. They change the add-on, portal, billing and team screens.
On 29/11/2026 the three programme specs (systems, packages, Mia) ran again on `main` at
`3ab421ac2` with this branch merged: 31 tests, all as expected (S2 failed, as its known defect
says). On 30/11/2026 they ran again on `main` at `1a11fecbd` (after pull requests 2738 and 2739,
which add the add-on preview switch) with this branch merged: 31 tests, all as expected, S2
failed as before, none flaky. The stress, capability and three-persona walkthrough numbers have
not been measured again on either.

How each row is counted:

- **capability**: vitest test cases in the section's files (the sort rule is in `sections.mjs`).
- **stress**: one scenario per section, 10 users for 20 seconds. Pass means that every endpoint,
  on its own measured answers, gives at least one expected answer, has p95 at or under 1500 ms and
  wrong answers at or under 1% (the runner accepts no limit above 5%), and that every rate limiter
  is shown to hold: it refuses at least one request and lets no more than its limit through.
  The rows dated 29/11/2026 were measured under an earlier rule that pooled a section's endpoints
  into one p95 and one error rate.
- **Rows withdrawn on 30/11/2026 (RA-8691):** the `admin-ops` stress row was recorded as passed
  and is now UNPROVEN. Its two endpoints take turns, one of them is the health check with a limit
  of 60 per 60 s, and the run recorded 3245 requests, so about 1600 went to the limited endpoint
  and no more than 60 of those can have been real answers if the limit held. The recorded p95 and
  error rate therefore mixed in the limiter's refusals. It needs a new run.
- **Citation removed on 30/11/2026 (RA-8691):** the `setup` product cell named the ABN-free
  signup spec (setup-no-abn). Its only test is switched off with `test.skip` because the screen it
  drives is not built, so it proves nothing about that flow.
- **Capability rows dated 29/11/2026** were counted before the counter reported a test file that
  failed outside its tests (for example one that did not load). Their "0 failed" is not proven by
  those rows alone. They have not been counted again.
- **systems**, **packages**: Playwright tests in `section-systems.spec.ts` and
  `addon-packages.spec.ts`. A SERVICE_CRM test counts for both `addons` and `integrations`.
  A systems pass means: signed-out access is refused, tenant A gets the endpoint's declared
  answer, and tenant B gets an answer from an allow-list (never a crash). **Tenant isolation is
  proven only on 5 endpoints**: the job list, one job, its photos, its sketches and the client
  list. On the other 26, tenant A's own answer carries no marker, so "B did not see A's data"
  proves nothing there. The test labels each endpoint "proven" or "not measured". Proving the
  rest needs a record of each section's own data made for tenant A, which this branch does
  not add.
- **walkthrough (Mia)**: the five tests in `staff-no-billing.spec.ts`, counted for `team`,
  `billing` and `addons`. S2 is marked `test.fail()` for a known defect; it ran and failed,
  so it counts as failed.
- **walkthrough (Olivia, Tom, Claire)**: each step counts once for every section it covers.
  PASS and PURCHASED count as passed. FAIL and EXPECTED-BY-CODE count as failed. SIMULATED,
  BYPASS and UNMEASURED count as skipped, because the step could not be measured here.
- `ios-shell` has no walkthrough row: no browser persona can drive the native shell.

<!-- results:start -->
| Section | Type | Run | Passed | Failed | Skipped | Source |
|---|---|---|---|---|---|---|
| `inspections` | capability (vitest, 297 files) | 3892 | 3892 | 0 | 0 | vitest local 29/11/2026 |
| `inspections` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 149 ms, 1952 requests, error rate 0 |
| `inspections` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `inspections` | walkthrough (Olivia, Tom, Claire steps) | 8 | 5 | 3 | 0 | walkthrough local 29/11/2026: T2 PASS, T3 PASS, T4 PASS, T5 EXPECTED-BY-CODE, T6 PASS, T7 FAIL, T12 PASS, T13 EXPECTED-BY-CODE |
| `reports` | capability (vitest, 206 files) | 1859 | 1859 | 0 | 0 | vitest local 29/11/2026 |
| `reports` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 92 ms, 3032 requests, error rate 0 |
| `reports` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `reports` | walkthrough (Olivia, Tom, Claire steps) | 3 | 0 | 2 | 1 | walkthrough local 29/11/2026: O7 BYPASS, T14 FAIL, C6 FAIL |
| `sketch` | capability (vitest, 172 files) | 1701 | 1701 | 0 | 0 | vitest local 29/11/2026 |
| `sketch` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 102 ms, 2538 requests, error rate 0 |
| `sketch` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `sketch` | walkthrough (Olivia, Tom, Claire steps) | 1 | 1 | 0 | 0 | walkthrough local 29/11/2026: T8 PASS |
| `clients-claims` | capability (vitest, 107 files) | 1999 | 1999 | 0 | 0 | vitest local 29/11/2026 |
| `clients-claims` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 111 ms, 2461 requests, error rate 0 |
| `clients-claims` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `clients-claims` | walkthrough (Olivia, Tom, Claire steps) | 1 | 1 | 0 | 0 | walkthrough local 29/11/2026: O11 PASS |
| `money` | capability (vitest, 117 files) | 1272 | 1272 | 0 | 0 | vitest local 29/11/2026 |
| `money` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 108 ms, 2425 requests, error rate 0 |
| `money` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `money` | walkthrough (Olivia, Tom, Claire steps) | 2 | 0 | 2 | 0 | walkthrough local 29/11/2026: O8 FAIL, C11 FAIL |
| `dashboard` | capability (vitest, 39 files) | 217 | 217 | 0 | 0 | vitest local 29/11/2026 |
| `dashboard` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 108 ms, 2575 requests, error rate 0 |
| `dashboard` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `dashboard` | walkthrough (Olivia, Tom, Claire steps) | 1 | 1 | 0 | 0 | walkthrough local 29/11/2026: O13 PASS |
| `auth` | capability (vitest, 56 files) | 403 | 403 | 0 | 0 | vitest local 29/11/2026 |
| `auth` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 71 ms, 4794 requests, error rate 0 |
| `auth` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `auth` | walkthrough (Olivia, Tom, Claire steps) | 2 | 2 | 0 | 0 | walkthrough local 29/11/2026: O2 PASS, T1 PASS |
| `setup` | capability (vitest, 46 files) | 520 | 520 | 0 | 0 | vitest local 29/11/2026 |
| `setup` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 219 ms, 1648 requests, error rate 0 |
| `setup` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `setup` | walkthrough (Olivia, Tom, Claire steps) | 1 | 1 | 0 | 0 | walkthrough local 29/11/2026: O3 PASS |
| `team` | capability (vitest, 30 files) | 271 | 271 | 0 | 0 | vitest local 29/11/2026 |
| `team` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 105 ms, 2721 requests, error rate 0 |
| `team` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `team` | walkthrough (Mia, Playwright) | 5 | 4 | 1 | 0 | staff-no-billing.spec.ts local 29/11/2026 |
| `team` | walkthrough (Olivia, Tom, Claire steps) | 1 | 1 | 0 | 0 | walkthrough local 29/11/2026: O10 PASS |
| `billing` | capability (vitest, 97 files) | 698 | 698 | 0 | 0 | vitest local 29/11/2026 |
| `billing` | packages (Playwright) | 3 | 3 | 0 | 0 | addon-packages.spec.ts local 29/11/2026 |
| `billing` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 82 ms, 3308 requests, error rate 0 |
| `billing` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `billing` | walkthrough (Mia, Playwright) | 5 | 4 | 1 | 0 | staff-no-billing.spec.ts local 29/11/2026 |
| `billing` | walkthrough (Olivia, Tom, Claire steps) | 3 | 0 | 1 | 2 | walkthrough local 29/11/2026: O5 BYPASS, O7 BYPASS, O12 FAIL |
| `addons` | capability (vitest, 31 files) | 270 | 270 | 0 | 0 | vitest local 29/11/2026 |
| `addons` | packages (Playwright) | 2 | 2 | 0 | 0 | addon-packages.spec.ts local 29/11/2026 |
| `addons` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 167 ms, 2012 requests, error rate 0 |
| `addons` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `addons` | walkthrough (Mia, Playwright) | 5 | 4 | 1 | 0 | staff-no-billing.spec.ts local 29/11/2026 |
| `addons` | walkthrough (Olivia, Tom, Claire steps) | 2 | 0 | 1 | 1 | walkthrough local 29/11/2026: O4 EXPECTED-BY-CODE, O6 BYPASS |
| `portal` | capability (vitest, 58 files) | 350 | 350 | 0 | 0 | vitest local 29/11/2026 |
| `portal` | stress (1 scenario, 10 users x 20 s) | 1 | 0 | 1 | 0 | stress.mjs local 29/11/2026: limiter on /api/portal/not-a-real-token let 61 answers through in 20 s; its limit is 60 per 900 s |
| `portal` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `portal` | walkthrough (Olivia, Tom, Claire steps) | 11 | 6 | 5 | 0 | walkthrough local 29/11/2026: C1 PASS, C2 PASS, C3 FAIL, C4 FAIL, C5 PASS, C6 FAIL, C7 PASS, C8 PASS, C9 PASS, C10 EXPECTED-BY-CODE, C11 FAIL |
| `ios-shell` | capability (vitest, 13 files) | 100 | 100 | 0 | 0 | vitest local 29/11/2026 |
| `ios-shell` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 13 ms, 29951 requests, error rate 0 |
| `ios-shell` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `ai` | capability (vitest, 127 files) | 1190 | 1190 | 0 | 0 | vitest local 29/11/2026 |
| `ai` | stress (1 scenario, 10 users x 20 s) | 1 | 0 | 1 | 0 | stress.mjs local 29/11/2026: limiter on /api/live-teacher/session let 31 answers through in 20 s; its limit is 30 per 60 s |
| `ai` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `ai` | walkthrough (Olivia, Tom, Claire steps) | 2 | 0 | 2 | 0 | walkthrough local 29/11/2026: T9 EXPECTED-BY-CODE, T10 EXPECTED-BY-CODE |
| `integrations` | capability (vitest, 91 files) | 917 | 917 | 0 | 0 | vitest local 29/11/2026 |
| `integrations` | packages (Playwright) | 2 | 2 | 0 | 0 | addon-packages.spec.ts local 29/11/2026 |
| `integrations` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 188 ms, 1950 requests, error rate 0 |
| `integrations` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `integrations` | walkthrough (Olivia, Tom, Claire steps) | 1 | 1 | 0 | 0 | walkthrough local 29/11/2026: O9 PASS |
| `compliance` | capability (vitest, 56 files) | 721 | 721 | 0 | 0 | vitest local 29/11/2026 |
| `compliance` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 171 ms, 1917 requests, error rate 0 |
| `compliance` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `compliance` | walkthrough (Olivia, Tom, Claire steps) | 2 | 0 | 2 | 0 | walkthrough local 29/11/2026: C3 FAIL, T11 FAIL |
| `admin-ops` | capability (vitest, 72 files) | 499 | 499 | 0 | 0 | vitest local 29/11/2026 |
| `admin-ops` | stress (1 scenario, 10 users x 20 s) | 1 | 0 | 0 | 1 | UNPROVEN since 30/11/2026 (RA-8691), not measured again. Was recorded passed: stress.mjs local 29/11/2026: p95 181 ms, 3245 requests, error rate 0 |
| `admin-ops` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `admin-ops` | walkthrough (Olivia, Tom, Claire steps) | 1 | 1 | 0 | 0 | walkthrough local 29/11/2026: O14 PASS |
| `public-site` | capability (vitest, 7 files) | 47 | 47 | 0 | 0 | vitest local 29/11/2026 |
| `public-site` | stress (1 scenario, 10 users x 20 s) | 1 | 1 | 0 | 0 | stress.mjs local 29/11/2026: p95 117 ms, 3589 requests, error rate 0 |
| `public-site` | systems (Playwright) | 1 | 1 | 0 | 0 | section-systems.spec.ts local 29/11/2026 |
| `public-site` | walkthrough (Olivia, Tom, Claire steps) | 1 | 1 | 0 | 0 | walkthrough local 29/11/2026: O1 PASS |
<!-- results:end -->

## Findings

Defects the programme found in the app. Each one names its evidence. None is fixed on this
branch: this branch adds tests only.

1. **An office manager's menu offers Account & Billing.** Mia (MANAGER, no billing rights) sees
   the billing pages in her dashboard menu. The pages themselves refuse her, so this is a menu
   defect, not a data leak. Evidence: `e2e/programme/staff-no-billing.spec.ts` step S2 fails;
   S3-S7 (she cannot reach the plan, add-ons or any Stripe action) pass.
2. **The durable rate limiter lets one or two extra answers through under a burst.** With 10
   users at once, `/api/portal/<token>` (limit 60 per 900 s) served 60, 61 or 62 answers across
   runs, and `/api/live-teacher/session` (limit 30 per 60 s) served 31. Cause:
   `rateLimitDurable()` in `lib/rate-limiter.ts` inserts a hit and then counts hits inside a
   READ COMMITTED transaction, so two requests at the same moment cannot see each other's insert
   and both count under the limit. Evidence: `scripts/test-programme/stress.mjs` portal and ai
   scenarios (the served count includes the one untimed warm-up request, which uses the same
   limiter bucket).

Withdrawn: an earlier run suggested the setup wizard's AI-key step blocks setup during the
trial. Once the walkthrough signed up with an accepted address, Olivia finished all 7 setup
steps with no AI key (O3 PASS). The earlier failure was a knock-on effect of the broken sign-up.

### Walkthrough steps that do not pass, and why

| Step | Outcome | Cause | Kind |
|---|---|---|---|
| O4 | EXPECTED-BY-CODE | A trial owner cannot buy an add-on (403 "Active subscription required"). | App rule |
| O5, O6, O7 | BYPASS | Checkout answers 500 and the webhook rejects a simulated event: the local stack has no Stripe keys. | Environment |
| O8 | FAIL | Job File Audit checkout answers 500: no Stripe keys. | Environment |
| O12 | FAIL | Billing portal: "No billing account found", because no real Stripe customer exists locally. | Environment |
| T5, T9, T10 | EXPECTED-BY-CODE | AI meter read, voice transcription and AI scope need the workspace's own AI key (402). | Environment and app rule |
| T7 | FAIL | Photo upload answers 500: no Cloudinary keys locally. | Environment |
| T11 | FAIL | A job in DRAFT cannot be signed (409). The walkthrough signs before processing is complete. | App rule |
| T13 | EXPECTED-BY-CODE | No Bluetooth meter can pair in a test browser. | Environment |
| T14 | FAIL | Submit needs photos (blocked by T7); a technician cannot close a job (MANAGER/ADMIN only). | Environment and app rule |
| C3 | FAIL | No client authority-form template: `prisma/seed-authority-forms.ts` was not run on the local database. | Environment |
| C4 | FAIL | Portal photo upload answers 500: no Cloudinary keys locally. | Environment |
| C6, C11 | FAIL | The report stays DRAFT without an AI key, so it cannot be downloaded or shared with an insurer. | Environment |
| C10 | EXPECTED-BY-CODE | Restoration Pulse is off by default and sends nothing without an email provider. | Environment and app rule |

The answer 500 from checkout and photo upload when a key is missing is worth a look: a clear
"not configured" answer would be easier to diagnose. It is not counted as a defect here.

### Test drift fixed on this branch

The first walkthrough run on this branch failed for reasons in the tests, not the app. The
fixes, grouped by kind:

| Kind | Steps | Fix |
|---|---|---|
| The test sent data the app refuses | O2, O10, O11 and Claire's seeded clients (reserved address domains); C1, C8, C9 (no idempotency key) | One owner for persona addresses: `walkthroughEmail()` in `e2e/walkthrough/recorder.ts`, enforced in CI by `scripts/test-programme/__tests__/walkthrough-addresses.test.mjs`. The job seed sends an `idempotency-key`. |
| A modal hid the page | T3, T5, T12 | The first-visit product tour is a modal dialog. Tom dismisses it once after signing in, through the endpoint its Skip button calls. |
| The test waited for words the app no longer shows | T3 ("Field Dashboard"), C1 ("Client Job Status Portal") | The tests now wait for the current heading. **Named limit:** the walkthroughs still find many elements by visible words, so a copy change can break them again. The lasting fix is test ids or roles on the elements the walkthroughs use; that is a change to app components and is not on this branch. |
| A text match hit more than one element | C2 | Waits for the section's own test id. |
| The test read the wrong response shape | T8 | Reads `estimate.lineItems`. |

/**
 * Full journey audit, round 1: owner-gated production journeys (NEEDS GO).
 *
 * Every test here touches production: it creates an account, sends email, or
 * moves money. None runs until Phill gives the GO for that journey, and each
 * journey has its own switch so one GO never unlocks another.
 *
 * Run (only after GO), from the repo root:
 *   RA_AUDIT_GO_SIGNUP=1 \
 *   npx playwright test audit/restoreassist/2026-12-21/needs-go/revenue-journeys.prod.spec.ts
 *
 * Generate the test password at run time; never print or save it here.
 * Stripe steps must use Stripe test mode on a non-production deployment, or a
 * real card with Phill's explicit GO for that charge.
 */
import { test } from "@playwright/test";

const go = (name: string) => process.env[`RA_AUDIT_GO_${name}`] === "1";

test.describe("J1 sign-up and trial (creates a production account)", () => {
  test.skip(!go("SIGNUP"), "NEEDS GO: creates a production account and sends a welcome email");

  // Unfinished on purpose. Sign-up lands on the setup wizard (/setup?welcome=1), not the dashboard, so a
  // half-written test would create a real account and then time out, and the same inbox cannot sign up twice.
  test("trial grant matches the founder ruling and persists across log out", async () => {
    test.fixme(
      true,
      "Fill in after GO: sign up, finish the setup wizard, read the trial credit counter (D-01: must be 10), log out, sign in with the same details, read the same counter",
    );
  });
});

// Bad sign-up input is covered, without sending anything, by J1b in
// docs/audit/full-journey/2026-12-21/__tests__/production.spec.ts.

test.describe("J8 subscribe to the A$99 licence (real charge)", () => {
  test.skip(!go("SUBSCRIBE"), "NEEDS GO: real A$99 charge unless run against a Stripe test-mode deployment");
  test("checkout → ACTIVE → billing page shows the plan", async () => {
    test.fixme(true, "Fill in after GO: sign in as the J1 test account, open /subscribe, pay, assert ACTIVE on /dashboard/subscription");
  });
});

test.describe("J7 invoice sent, paid and job closed (email to a controlled inbox)", () => {
  test.skip(!go("INVOICE"), "NEEDS GO: sends an invoice email; online payment moves money");
  test("manual bank payment marks PAID on a base licence (D-02)", async () => {
    test.fixme(true, "Fill in after GO: create job → report → estimate → invoice on screens, send to the controlled inbox, record bank payment, close job");
  });
});

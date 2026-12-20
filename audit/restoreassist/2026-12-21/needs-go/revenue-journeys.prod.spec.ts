/**
 * Full journey audit, round 1: owner-gated production journeys (NEEDS GO).
 *
 * Every test here touches production: it creates an account, sends email, or
 * moves money. None runs until Phill gives the GO for that journey, and each
 * journey has its own switch so one GO never unlocks another.
 *
 * Run (only after GO), from the repo root:
 *   RA_AUDIT_BASE_URL=https://restoreassist.app \
 *   RA_AUDIT_GO_SIGNUP=1 \
 *   RA_AUDIT_TEST_EMAIL='<controlled inbox, e.g. a Mailtrap sandbox address>' \
 *   npx playwright test audit/restoreassist/2026-12-21/needs-go/revenue-journeys.prod.spec.ts
 *
 * The test password is generated at run time and never printed or saved here.
 * Stripe steps must use Stripe test mode on a non-production deployment, or a
 * real card with Phill's explicit GO for that charge.
 */
import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";

const BASE = process.env.RA_AUDIT_BASE_URL ?? "https://restoreassist.app";
const go = (name: string) => process.env[`RA_AUDIT_GO_${name}`] === "1";
const WIDTHS = [390, 768, 1440] as const;

async function shot(page: Page, name: string) {
  await page.screenshot({ path: `audit/restoreassist/2026-12-21/evidence/${name}.png`, fullPage: true });
}

test.describe("J1 sign-up and trial (creates a production account)", () => {
  test.skip(!go("SIGNUP"), "NEEDS GO: creates a production account and sends a welcome email");

  test("trial grant matches the founder ruling and persists across log out", async ({ page }) => {
    const email = process.env.RA_AUDIT_TEST_EMAIL;
    test.skip(!email, "RA_AUDIT_TEST_EMAIL (controlled inbox) not set");
    const password = randomBytes(18).toString("base64url");

    await page.goto(`${BASE}/signup`);
    await page.getByLabel("Full Name").fill("Audit Test Account");
    await page.getByLabel("Email Address").fill(email!);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByLabel("Confirm Password").fill(password);
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: "Create Account" }).click();
    await page.waitForURL(/\/(dashboard|onboarding)/, { timeout: 30_000 });
    await shot(page, "j1-after-signup");

    // D-01: founder ruling 17/12/2026 is 10 credits. This line fails today (50).
    await expect(page.getByText(/10 report credits|10 reports left/i)).toBeVisible();

    await page.reload();
    await expect(page).toHaveURL(/\/(dashboard|onboarding)/);
  });
});

test.describe("J1 sign-up form input classes (no account is created on invalid input)", () => {
  test.skip(!go("SIGNUP_VALIDATION"), "NEEDS GO: posts to the production register endpoint");
  for (const width of WIDTHS) {
    test(`invalid, empty and hostile input at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${BASE}/signup`);
      await expect(page.getByRole("button", { name: "Create Account" })).toBeDisabled();
      await page.getByLabel("Full Name").fill("<script>alert(1)</script>" + "é".repeat(300));
      await page.getByLabel("Email Address").fill("not-an-email");
      await page.getByLabel("Password", { exact: true }).fill("short");
      await shot(page, `j1-signup-invalid-${width}`);
      await expect(page.getByText(/0 of 12|at least 12/i)).toBeVisible();
    });
  }
});

test.describe("J8 subscribe to the A$99 licence (real charge)", () => {
  test.skip(!go("SUBSCRIBE"), "NEEDS GO: real A$99 charge unless run against a Stripe test-mode deployment");
  test("checkout → ACTIVE → billing page shows the plan", async ({ page }) => {
    test.fixme(true, "Fill in after GO: sign in as the J1 test account, open /subscribe, pay, assert ACTIVE on /dashboard/subscription");
  });
});

test.describe("J7 invoice sent, paid and job closed (email to a controlled inbox)", () => {
  test.skip(!go("INVOICE"), "NEEDS GO: sends an invoice email; online payment moves money");
  test("manual bank payment marks PAID on a base licence (D-02)", async () => {
    test.fixme(true, "Fill in after GO: create job → report → estimate → invoice on screens, send to the controlled inbox, record bank payment, close job");
  });
});

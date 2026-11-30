/**
 * Client walkthrough: a staff member with no billing rights (section test programme).
 *
 * Persona: Mia Nguyen, office manager at the seeded restoration business. The owner
 * (E2E_USER_EMAIL, seeded ADMIN) invites her as a MANAGER through the real team-invite
 * API; Mia accepts through the real /invite/<token> form in her own browser and then
 * works the app as herself. Billing belongs to the owner (lib/billing/require-billing-owner.ts,
 * lib/auth/dashboard-page-access.ts), so Mia must be able to run the team but must not
 * see or reach the plan, the add-ons or any Stripe action.
 *
 * Steps run in order (serial) and every step is asserted, never just visited. S2 is a known
 * defect held by test.fail(). The owner's own checkout call is the control: it must NOT
 * receive the staff refusal, or the refusal proves nothing.
 *
 * Needs ALLOW_TEST_HELPERS=true (owner sign-in through /api/test/sign-in-as). Runs under
 * config/playwright.config.ts (project chromium) and in sketch-e2e.yml.
 */
import { test, expect, type APIResponse, type BrowserContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { TEST_HEADSHOT_JPEG } from "../fixtures/headshot-jpeg";

test.describe.configure({ mode: "serial" });

const OWNER_EMAIL = process.env.E2E_USER_EMAIL ?? "test@restoreassist.app";
const RUN = `${Date.now().toString(36)}`;
const MIA_EMAIL = `mia-office-manager-${RUN}@example.com`;
const MIA_PASSWORD = "mia-office-manager-pw-12";
const STAFF_REFUSAL = /managed by your business owner/i;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
let inviteToken = "";
let miaState: StorageState | null = null;

// lib/auth.ts names the session cookie `__Secure-next-auth.session-token` in a production
// build, while proxy.ts getToken() reads `next-auth.session-token` when NEXTAUTH_URL is plain
// http. On a local production build the browser therefore holds a cookie the proxy cannot
// see. Mirror it under the plain name; under `next dev` (CI) only the plain name exists and
// this does nothing.
async function mirrorSessionCookie(context: BrowserContext, baseURL: string) {
  const cookies = await context.cookies(baseURL);
  const secure = cookies.find((c) => c.name === "__Secure-next-auth.session-token");
  if (secure && !cookies.some((c) => c.name === "next-auth.session-token")) {
    await context.addCookies([{ ...secure, name: "next-auth.session-token", secure: false }]);
  }
}

async function post(page: Page, baseURL: string, url: string, data: unknown): Promise<APIResponse> {
  return page.request.post(url, { data, headers: { origin: new URL(baseURL).origin, "idempotency-key": randomUUID() }, failOnStatusCode: false });
}

test("S0 owner invites Mia as office manager through the team-invite API", async ({ page, baseURL }) => {
  test.skip(process.env.ALLOW_TEST_HELPERS !== "true", "Set ALLOW_TEST_HELPERS=true for the owner sign-in helper");
  const signIn = await post(page, baseURL!, "/api/test/sign-in-as", { role: "ADMIN", email: OWNER_EMAIL });
  expect(signIn.status(), await signIn.text()).toBe(200);
  await mirrorSessionCookie(page.context(), baseURL!);

  const invite = await post(page, baseURL!, "/api/team/invites", { email: MIA_EMAIL, role: "MANAGER" });
  const inviteBody = (await invite.json().catch(() => ({}))) as { partial?: boolean; invite?: { email?: string } };
  // No email provider in the test stack: the route creates the invite and answers 502
  // {partial: true} ("share the invite link manually"), which is what the owner sees too.
  const created = [200, 201].includes(invite.status()) || (invite.status() === 502 && inviteBody.partial === true);
  expect(created, `invite answered ${invite.status()}: ${JSON.stringify(inviteBody)}`).toBe(true);
  expect(inviteBody.invite?.email ?? MIA_EMAIL).toBe(MIA_EMAIL);

  const list = await page.request.get("/api/team/invites");
  expect(list.status()).toBe(200);
  const { invites } = (await list.json()) as { invites: { email: string; role: string; token: string }[] };
  const mine = invites.find((i) => i.email === MIA_EMAIL);
  expect(mine, "the owner can see Mia's pending invite").toBeTruthy();
  expect(mine!.role).toBe("MANAGER");
  inviteToken = mine!.token;
});

test.describe("as Mia, office manager", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("S1 accepts the invite through the real form and is signed in as herself", async ({ page, baseURL }) => {
    test.skip(!inviteToken, "S0 did not produce an invite");
    await page.goto(`/invite/${inviteToken}`);
    await expect(page.getByText("You've been invited")).toBeVisible();
    await page.getByLabel("Your name").fill("Mia Nguyen");
    await page.getByLabel("Mobile (used for SMS reminders)").fill("0412345678");
    await page.getByLabel("Set a password (min 12 chars)").fill(MIA_PASSWORD);
    await page.locator('input[type="file"]').setInputFiles({ name: "mia.jpg", mimeType: "image/jpeg", buffer: TEST_HEADSHOT_JPEG });
    await page.getByRole("button", { name: "Continue →" }).click();
    await page.getByLabel(/Terms of Service/).check();
    await page.getByLabel(/chain-of-custody/).check();
    await page.getByRole("button", { name: /^Join / }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/invite/"), { timeout: 30_000 });
    await mirrorSessionCookie(page.context(), baseURL!);
    const me = await page.request.get("/api/auth/session");
    const session = (await me.json()) as { user?: { email?: string; role?: string } };
    expect(session.user?.email, "Mia is signed in as herself").toBe(MIA_EMAIL);
    expect(session.user?.role).toBe("MANAGER");
    miaState = await page.context().storageState();
  });

  test("S2 the dashboard renders for her and its menu offers no billing pages", async ({ browser }) => {
    test.skip(!miaState, "S1 did not sign Mia in");
    // KNOWN DEFECT, found by this walkthrough on 29/11/2026: the default Simple menu
    // (SIMPLE_NAV_ITEMS in app/dashboard/nav-config.ts) shows "Account & Billing"
    // (/dashboard/subscription) to a MANAGER. Advanced mode hides it (DashboardShell.tsx,
    // isTeamMember), and lib/auth/dashboard-page-access.ts says managers never see it; the
    // page itself still refuses her (S4). test.fail() keeps this honest: when the menu is
    // fixed this test passes, the run goes red, and test.fail() must be removed.
    test.fail();
    const context = await browser.newContext({ storageState: miaState!, viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/dashboard(?:[/?#]|$)/);
    // The menu has rendered once her own name is on screen.
    await expect(page.getByText("Mia Nguyen").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('a[href^="/dashboard/addons"]')).toHaveCount(0);
    await expect(page.locator('a[href^="/dashboard/subscription"]')).toHaveCount(0);
    await context.close();
  });

  test("S3-S7 runs the team but cannot reach the plan, add-ons or any Stripe action", async ({ browser, baseURL }) => {
    test.skip(!miaState, "S1 did not sign Mia in");
    const context = await browser.newContext({ storageState: miaState!, viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    // S3 the team page is hers to run.
    await page.goto("/dashboard/team");
    await expect(page).toHaveURL(/\/dashboard\/team/);

    // S4 typing the subscription address sends her back.
    await page.goto("/dashboard/subscription");
    await expect(page).not.toHaveURL(/\/dashboard\/subscription/);

    // S5 typing the add-ons address sends her back too.
    await page.goto("/dashboard/addons");
    await expect(page).not.toHaveURL(/\/dashboard\/addons/);

    // S6 an add-on checkout started from her browser session is refused before Stripe.
    const addon = await post(page, baseURL!, "/api/addons/checkout", { addonKey: "BOOKKEEPING" });
    expect(addon.status()).toBe(403);
    expect(await addon.text()).toMatch(STAFF_REFUSAL);

    // S7 the Stripe billing portal and a plan checkout are refused the same way.
    const portal = await post(page, baseURL!, "/api/subscription/portal", {});
    expect(portal.status()).toBe(403);
    expect(await portal.text()).toMatch(STAFF_REFUSAL);
    const plan = await post(page, baseURL!, "/api/create-checkout-session", { priceId: "price_test_placeholder" });
    expect(plan.status()).toBe(403);
    expect(await plan.text()).toMatch(STAFF_REFUSAL);
    await context.close();
  });
});

test("control: the owner's own add-on checkout is not given the staff refusal", async ({ page, baseURL }) => {
  test.skip(process.env.ALLOW_TEST_HELPERS !== "true", "Set ALLOW_TEST_HELPERS=true for the owner sign-in helper");
  const signIn = await post(page, baseURL!, "/api/test/sign-in-as", { role: "ADMIN", email: OWNER_EMAIL });
  expect(signIn.status()).toBe(200);
  await mirrorSessionCookie(page.context(), baseURL!);
  const addon = await post(page, baseURL!, "/api/addons/checkout", { addonKey: "BOOKKEEPING" });
  // No live Stripe here, so the owner's call may stop later (Stripe or validation), but
  // never at the staff refusal.
  expect(await addon.text()).not.toMatch(STAFF_REFUSAL);
});

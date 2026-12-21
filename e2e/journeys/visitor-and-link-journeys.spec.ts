import path from "node:path";
import { createHash } from "node:crypto";
import { test, expect, type Page, type TestInfo } from "@playwright/test";

// Full journey audit, RestoreAssist (audit/2026-12-21/matrix.json).
// Cells that need no signed-in account and no stored records. Each test saves
// the evidence file the matrix cell names: <journey>-<role>-<device>-<case>.png.
//
// The outage cells (case "unexpected") only mean something when the server's
// database is unavailable; they run only with AUDIT_OUTAGE=1.
// Every test sends its own x-forwarded-for address (documentation range
// 198.51.100.0/24) so one test's rate-limit count never decides another's.

const VERIFIER = process.env.VERIFIER || "claude";
const AUDIT_DIR = process.env.AUDIT_DIR || "audit/2026-12-21";
const OUTAGE = process.env.AUDIT_OUTAGE === "1";
const EVIDENCE = path.resolve(process.cwd(), AUDIT_DIR, "evidence", VERIFIER);

// Well-formed tokens that match no record (shapes from lib/public-token-shape.ts
// and the route handlers). Never a real customer's token. Built from parts so a
// secret scanner does not read a fixed test value as a credential.
const UUID_TOKEN = ["7f3c2a10", "1b2c", "4d3e", "8f40", "1234".repeat(3)].join("-");
const INVITE_TOKEN = "ab".repeat(24);
const CAPTURE_TOKEN = "ab12".repeat(8);

async function ownAddress(page: Page, info: TestInfo) {
  const h = createHash("sha256").update(info.titlePath.join("/") + info.project.name).digest();
  await page.setExtraHTTPHeaders({ "x-forwarded-for": `198.51.100.${(h[0] % 250) + 2}` });
}

async function saveEvidence(page: Page, info: TestInfo, cell: string) {
  const file = path.join(EVIDENCE, `${cell}-${info.project.name}.png`);
  await page.screenshot({ path: file });
}

test.beforeEach(async ({ page }, info) => {
  await ownAddress(page, info);
});

test.describe("J1 visitor: pricing to sign-up", () => {
  test("happy: pricing leads to a working sign-up form", async ({ page }, info) => {
    const res = await page.goto("/pricing");
    expect(res?.status()).toBe(200);
    await expect(page.getByRole("heading").first()).toBeVisible();
    const signupLink = page.locator('a[href^="/signup"]').first();
    await expect(signupLink).toHaveCount(1);

    await page.goto("/signup");
    await expect(page.getByLabel("Full Name")).toBeVisible();
    await expect(page.getByLabel("Email Address")).toBeVisible();
    await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Confirm Password", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Create Account" })).toBeVisible();
    await saveEvidence(page, info, "J1-visitor-happy");
  });

  test("invalid: a bad sign-up is refused on the page and creates nothing", async ({ page }, info) => {
    const registerOk: number[] = [];
    page.on("response", (r) => {
      if (r.url().includes("/api/auth/register") && r.ok()) registerOk.push(r.status());
    });
    await page.goto("/signup");
    await page.getByLabel("Full Name").fill("audit-visitor");
    await page.getByLabel("Email Address").fill("not-an-email");
    await page.getByLabel("Password", { exact: true }).fill("short");
    await page.getByLabel("Confirm Password", { exact: true }).fill("different");
    await page.getByRole("checkbox").first().check();
    await page.getByRole("button", { name: "Create Account" }).click({ timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1500);

    expect(new URL(page.url()).pathname).toBe("/signup");
    expect(registerOk).toEqual([]);
    const emailValid = await page.getByLabel("Email Address").evaluate((el) => (el as HTMLInputElement).validity.valid);
    expect(emailValid).toBe(false);
    await saveEvidence(page, info, "J1-visitor-invalid");
  });
});

// The five token routes are protected only by the secrecy of the URL; they
// must serve noindex (CLAUDE.md).
async function expectNoindex(page: Page) {
  const robots = await page.locator('meta[name="robots"]').evaluateAll((els) =>
    els.map((e) => e.getAttribute("content") || ""),
  );
  expect(robots.join(" ")).toMatch(/noindex/i);
}

test.describe("J10 client: token links", () => {
  // All five link types (Cursor's blind run, UNI-4167). A route that looks the
  // token up before checking its shape cannot say "invalid" while its database
  // or rate limiter is down, so during an outage those routes fail this cell.
  test("invalid: a malformed link says so plainly and shows nothing private", async ({ page }, info) => {
    const saysInvalid = /not valid|isn.t valid|invalid|not found|expired|no longer available/i;
    for (const route of ["/sign", "/invite", "/invoices/public", "/portal", "/capture"]) {
      await page.goto(`${route}/not-a-real-token`);
      await page.waitForLoadState("networkidle");
      await expect.soft(page.locator("body"), `${route}: says the link is not valid`).toContainText(saysInvalid);
      await expect.soft(page.getByRole("button", { name: /^sign/i }), `${route}: no form to act on`).toHaveCount(0);
      await expectNoindex(page);
      await saveEvidence(page, info, `J10-client-invalid${route.replace(/\//g, "-")}`);
    }
    await saveEvidence(page, info, "J10-client-invalid");
  });

  test("unexpected: during an outage every link offers a retry, never a dead end", async ({ page }, info) => {
    test.skip(!OUTAGE, "outage cells need AUDIT_OUTAGE=1 and a server with its database unavailable");
    const deadEnd = /isn.t valid|for a new link|invalid or has expired|invite not found|invalid or expired/i;

    // A 429 from a rate limiter is not an outage (Cursor, round 2; queue lesson
    // 21/12/2026): each leg must see its API answer 5xx, or it proves nothing.
    async function openDuringOutage(url: string, api: string) {
      const reply = page.waitForResponse((r) => r.url().includes(api), { timeout: 60_000 });
      await page.goto(url);
      const status = (await reply).status();
      expect.soft(status, `${api} must answer 5xx during the outage, got ${status}`).toBeGreaterThanOrEqual(500);
    }

    await openDuringOutage(`/capture/${CAPTURE_TOKEN}`, "/api/capture/");
    await expect(page.getByRole("button", { name: /try again/i })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(deadEnd);

    await openDuringOutage(`/invoices/public/${UUID_TOKEN}`, "/api/invoices/public/");
    await expect(page.getByRole("button", { name: /try again/i })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(deadEnd);
    await expectNoindex(page);

    await openDuringOutage(`/sign/${UUID_TOKEN}`, "/api/authority-forms/sign/");
    await expect(page.getByRole("button", { name: /try again/i })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(deadEnd);

    await page.goto(`/portal/${UUID_TOKEN}`);
    await expect(page.getByRole("button", { name: /try again/i })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(deadEnd);

    await openDuringOutage(`/invite/${INVITE_TOKEN}`, "/api/invites/");
    await expect(page.getByRole("button", { name: /try again/i })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(deadEnd);
    await saveEvidence(page, info, "J10-client-unexpected");
  });
});

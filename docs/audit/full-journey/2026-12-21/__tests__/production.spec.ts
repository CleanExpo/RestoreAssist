import { expect, noSidewaysScroll, shot, test } from "./read-only";

/**
 * Production journeys a visitor or a client can start without an account.
 * Titles begin with the journey id used in coverage-matrix.json. read-only.ts stops every write.
 */
const HEALTH = "/api/health";
const EXPECTED_SHA = process.env.PROD_SHA || "";
/** Built, not typed, so no scanner reads it as a credential. Never issued by the app. */
const UNKNOWN_TOKEN = ["audit", "unknown", "link"].join("-");

test.beforeAll(async ({ request }) => {
  const body = await (await request.get(HEALTH)).json();
  expect(EXPECTED_SHA, "set PROD_SHA to the deployed commit").not.toBe("");
  expect(body.deploymentSha, "production moved to another commit").toBe(EXPECTED_SHA);
});

test("CONTROL write-block: a POST is stopped before it leaves the browser", async ({ page, watch }) => {
  await page.goto("/pricing");
  const outcome = await page.evaluate(() =>
    fetch("/api/health", { method: "POST" }).then(
      () => "sent",
      () => "stopped",
    ),
  );
  expect(outcome).toBe("stopped");
  expect(watch.blocked.some((b) => b.startsWith("POST ") && b.endsWith("/api/health"))).toBe(true);
});

test("J1a pricing leads to a usable sign-up form, and survives a refresh", async ({ page, watch }, info) => {
  await page.goto("/pricing");
  await expect(page.getByText("$99", { exact: false }).first()).toBeVisible();
  await noSidewaysScroll(page);
  await page.getByRole("link", { name: /Start free trial — \$99 AUD\/month after/i }).click();
  await expect(page).toHaveURL(/\/signup/);
  for (const name of ["name", "email", "password", "confirmPassword"])
    await expect(page.locator(`input[name="${name}"]`)).toBeEditable();
  await page.reload();
  await expect(page.locator('input[name="email"]')).toBeEditable();
  await expect(page.getByRole("button", { name: "Create Account" })).toBeDisabled();
  await noSidewaysScroll(page);
  await shot(page, "J1a", info.project.name);
  expect(watch.consoleErrors).toEqual([]);
  expect(watch.badResponses).toEqual([]);
});

test("J1b sign-up refuses a bad email, and mismatched passwords, without calling the server", async ({
  page,
  watch,
}, info) => {
  // The site refuses reserved addresses such as example.com before it looks at the passwords,
  // so this uses a company domain. Nothing is sent: read-only.ts stops every write.
  const good = ["audit-visitor", "carsi.com.au"].join("@");
  const long = "a long enough audit sentence";
  const attempts = [
    { email: "not-an-email", password: long, confirm: long, says: null },
    { email: good, password: long, confirm: `${long} but different`, says: "Passwords do not match" },
    { email: good, password: "short", confirm: "short", says: "Password must be at least 12 characters" },
  ];
  for (const a of attempts) {
    await page.goto("/signup");
    await page.locator('input[name="name"]').fill("Audit Visitor");
    await page.locator('input[name="email"]').fill(a.email);
    await page.locator('input[name="password"]').fill(a.password);
    await page.locator('input[name="confirmPassword"]').fill(a.confirm);
    await page.locator('input[type="checkbox"]').first().check();
    const create = page.getByRole("button", { name: "Create Account" });
    if (await create.isEnabled()) await create.click();
    if (a.says) await expect(page.getByText(a.says, { exact: true }).first()).toBeVisible();
    else
      expect(
        await page.locator('input[name="email"]').evaluate((e: HTMLInputElement) => e.validationMessage),
      ).not.toBe("");
    await expect(page).toHaveURL(/\/signup/);
  }
  await shot(page, "J1b", info.project.name);
  // A sign-up the page did try to send would have been stopped and listed here.
  expect(watch.blocked.filter((b) => b.includes("/api/auth/")), "sign-up was sent").toEqual([]);
});

test("J1c New Zealand visitor can switch pricing and sign-up to New Zealand", async ({ page }, info) => {
  const seen: Record<string, boolean> = {};
  for (const path of ["/pricing", "/signup"]) {
    await page.goto(path);
    await page.waitForLoadState("networkidle").catch(() => undefined);
    const nz = /New Zealand|\bNZ\b|NZD/;
    const controls = page.locator("button, a, select, input, [role=switch], [role=radio], [role=combobox]");
    const names = await controls.evaluateAll((els) =>
      els.map((e) => `${e.textContent} ${e.getAttribute("aria-label")} ${e.getAttribute("title")}`),
    );
    seen[path] = names.some((n) => nz.test(n));
    if (path === "/pricing") await shot(page, "J1c", info.project.name);
  }
  expect(seen).toEqual({ "/pricing": true, "/signup": true });
  // A label is not a working switch: use it, and the page must then show New Zealand dollars.
  for (const path of ["/pricing", "/signup"]) {
    await page.goto(path);
    const nz = /New Zealand|\bNZ\b|NZD/;
    const list = page.locator("select").filter({ hasText: nz });
    if (await list.count()) {
      const option = await list.first().locator("option").filter({ hasText: nz }).first().getAttribute("value");
      await list.first().selectOption(option);
    } else await page.locator("button, a, label, [role=switch], [role=radio]").filter({ hasText: nz }).first().click();
    await expect(page.locator("main, body").first()).toContainText(/NZD \$?\d|NZ\$\s?\d|\$\d+ NZD/);
  }
});

test("J1d trial credits on pricing and sign-up match the founder ruling of 10", async ({ page }) => {
  for (const path of ["/pricing", "/signup"]) {
    await page.goto(path);
    const text = await page.locator("body").innerText();
    const shown = [...text.matchAll(/(\d+)\s+(?:inspection )?report credits/gi)].map((m) => Number(m[1]));
    expect(shown.length, `no trial credit figure on ${path}`).toBeGreaterThan(0);
    expect(new Set(shown), `trial credits on ${path}`).toEqual(new Set([10]));
  }
});

test("J3a signed-out visitors are sent to log in from every signed-in area, and return after", async ({
  page,
  watch,
}, info) => {
  for (const path of ["/dashboard", "/dashboard/inspections", "/dashboard/reports", "/dashboard/invoices"]) {
    await page.goto(path);
    await expect(page).toHaveURL(new RegExp(`/login\\?callbackUrl=${encodeURIComponent(path)}`));
    await expect(page.locator('input[name="email"]')).toBeEditable();
  }
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(page).toHaveURL(/\/login/);
  await noSidewaysScroll(page);
  await shot(page, "J3a", info.project.name);
  expect(watch.badResponses).toEqual([]);
});

test("J8a subscribe asks a signed-out visitor to log in, then returns to the subscription page", async ({
  page,
}, info) => {
  await page.goto("/subscribe");
  await expect(page).toHaveURL(/\/login\?callbackUrl=%2Fdashboard%2Fsubscription/);
  await shot(page, "J8a", info.project.name);
});

const TOKEN_PAGES = [
  ["sign", "/sign/", /Invalid or expired signing link/i],
  ["capture", "/capture/", /capture link isn.t valid/i],
  ["invite", "/invite/", /Invite not found/i],
  ["invoice", "/invoices/public/", /Invoice not found/i],
  ["portal", "/portal/", /job link has expired/i],
] as const;

for (const [name, base, message] of TOKEN_PAGES) {
  test(`J10 ${name} link that was never issued is refused, hidden from search, shows no form`, async ({
    page,
    watch,
  }, info) => {
    await page.goto(base + UNKNOWN_TOKEN);
    await expect(page.getByText(message).first()).toBeVisible();
    await expect(page.locator('meta[name="robots"]').first()).toHaveAttribute("content", /noindex/);
    await expect(page.locator("form")).toHaveCount(0);
    await noSidewaysScroll(page);
    await shot(page, `J10-${name}`, info.project.name);
    expect(watch.badResponses).toEqual([]);
  });
}

test("J10z a client's invoice page does not show RestoreAssist's sales assistant", async ({ page }, info) => {
  await page.goto(`/invoices/public/${UNKNOWN_TOKEN}`);
  await expect(page.getByText(/Invoice not found/i)).toBeVisible();
  // The assistant mounts a moment after the page; give it the time it had when it was seen.
  await page.waitForTimeout(5_000);
  await shot(page, "J10z", info.project.name);
  await expect(page.getByRole("button", { name: /Open Margot/i })).toHaveCount(0);
});

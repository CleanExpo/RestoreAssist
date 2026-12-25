import { createRequire } from "node:module";
import type { Page } from "@playwright/test";
import { expect, noSidewaysScroll, shot, test as base } from "../../2026-12-21/__tests__/read-only";

/**
 * Round 2: more of each journey that a signed-out person can check on production (UNI-4148).
 * Titles begin with the row id in coverage-matrix.json. read-only.ts stops every write in the browser,
 * so the "server cannot be reached" rows use that stop as the failure.
 */
const EXPECTED_SHA = process.env.PROD_SHA || "";
const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const PLANT = process.env.PLANT || "";

/** Faults planted in the browser only, to prove each row below can go red for its own reason. */
const test = base.extend<{ plant: void }>({
  plant: [
    async ({ page, watch }, use) => {
      void watch; // read-only.ts must route first, so that these routes win over it
      if (PLANT === "open")
        await page.route(/\/api\/(inspections|reports|invoices|clients|subscription|notifications)$/, (r) =>
          r.fulfill({ status: 200, json: { data: [{ id: "planted" }] } }),
        );
      if (PLANT === "dead") await page.route(/\/faq$/, (r) => r.fulfill({ status: 404, body: "planted" }));
      if (PLANT === "false-success")
        await page.route(/\/api\/auth\/(forgot-password|register)$/, (r) => r.fulfill({ status: 200, json: {} }));
      if (PLANT === "no-google")
        await page.addInitScript(() => {
          setInterval(() => {
            for (const b of document.querySelectorAll("button")) if (/google/i.test(b.textContent || "")) b.remove();
          }, 20);
        });
      if (PLANT === "axe")
        await page.addInitScript(() => {
          addEventListener("load", () => document.body.append(document.createElement("select")));
        });
      await use();
    },
    { auto: true },
  ],
});

test.beforeAll(async ({ request }) => {
  const body = await (await request.get("/api/health")).json();
  expect(EXPECTED_SHA, "set PROD_SHA to the deployed commit").not.toBe("");
  expect(body.deploymentSha, "production moved to another commit").toBe(EXPECTED_SHA);
});

/** GET inside the page, so the browser's own rules and the planted faults both apply. */
async function statusOf(page: Page, url: string) {
  return page.evaluate(
    (u) =>
      fetch(u, { redirect: "follow" }).then(async (r) => ({ status: r.status, body: (await r.text()).slice(0, 300) })),
    url,
  );
}

test("J1e password reset: a bad email is refused, and a failed request never claims a code was sent", async ({
  page,
  watch,
}, info) => {
  await page.goto("/login");
  await page.getByRole("link", { name: /forgot/i }).first().click();
  await expect(page).toHaveURL(/\/forgot-password/);
  const email = page.locator('input[type="email"]');
  await email.fill("not-an-email");
  await page.locator('button[type="submit"]').click();
  expect(await email.evaluate((e: HTMLInputElement) => e.validationMessage)).not.toBe("");
  expect(watch.blocked.filter((b) => b.includes("/api/auth/forgot-password"))).toEqual([]);

  await email.fill(["audit-visitor", "carsi.com.au"].join("@"));
  await page.locator('button[type="submit"]').click();
  await expect(page.getByRole("alert").filter({ hasText: /try again/i }).first()).toBeVisible();
  await expect(email).toBeVisible();
  await expect(page.getByPlaceholder("000000")).toHaveCount(0);
  await noSidewaysScroll(page);
  await shot(page, "J1e", info.project.name);
});

test("J1f sign-up that cannot reach the server says so and keeps what was typed", async ({ page, watch }, info) => {
  await page.goto("/signup");
  const typed = { name: "Audit Visitor", email: ["audit-visitor", "carsi.com.au"].join("@") };
  const phrase = "a long enough audit sentence";
  await page.locator('input[name="name"]').fill(typed.name);
  await page.locator('input[name="email"]').fill(typed.email);
  await page.locator('input[name="password"]').fill(phrase);
  await page.locator('input[name="confirmPassword"]').fill(phrase);
  await page.locator('input[type="checkbox"]').first().check();
  await page.getByRole("button", { name: "Create Account" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "An error occurred. Please try again." })).toBeVisible();
  // The error must come from the stopped sign-up, not from a later step.
  expect(watch.blocked.filter((b) => b.endsWith("/api/auth/register"))).toHaveLength(1);
  await expect(page).toHaveURL(/\/signup/);
  await expect(page.locator('input[name="name"]')).toHaveValue(typed.name);
  await expect(page.locator('input[name="email"]')).toHaveValue(typed.email);
  await expect(page.getByRole("button", { name: "Create Account" })).toBeEnabled();
  await shot(page, "J1f", info.project.name);
});

test("J1g every public page in the sitemap, and every internal link on the main pages, opens", async ({
  page,
}, info) => {
  test.setTimeout(240_000);
  await page.goto("/");
  await shot(page, "J1g", info.project.name);
  const map = await page.evaluate(() => fetch("/sitemap.xml").then((r) => r.text()));
  const paths = new Set([...map.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname));
  expect(paths.size, "sitemap lists pages").toBeGreaterThan(20);
  for (const from of ["/", "/pricing", "/signup", "/login", "/help", "/support", "/contact"]) {
    await page.goto(from);
    const links = await page
      .locator("a[href]")
      .evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href).filter((h) => h.startsWith(location.origin)));
    for (const l of links) paths.add(new URL(l).pathname);
  }
  const broken: string[] = [];
  for (const p of [...paths].sort()) {
    const { status } = await statusOf(page, p);
    if (status >= 400) broken.push(`${status} ${p}`);
    await page.waitForTimeout(150);
  }
  await info.attach("links.json", { body: JSON.stringify([...paths].sort()), contentType: "application/json" });
  expect(broken).toEqual([]);
});

for (const path of ["/", "/pricing", "/signup", "/login", "/forgot-password", "/contact"]) {
  test(`J1h ${path} has no serious accessibility fault or console error`, async ({ page, watch }, info) => {
    await page.goto(path);
    await page.waitForTimeout(2_500);
    await shot(page, `J1h${path === "/" ? "-home" : path.replace("/", "-")}`, info.project.name);
    const siteErrors = [...watch.consoleErrors]; // before axe, which logs errors of its own
    await page.addScriptTag({ path: AXE });
    const faults = await page.evaluate(async () => {
      const axe = (window as unknown as { axe: { run: (d: Document, o: object) => Promise<{ violations: Fault[] }> } })
        .axe;
      type Fault = { id: string; impact: string; nodes: { target: string[]; failureSummary: string }[] };
      const tags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
      const { violations } = await axe.run(document, { preload: false, runOnly: { type: "tag", values: tags } });
      return violations
        .filter((v) => v.impact === "serious" || v.impact === "critical")
        .map((v) => ({ id: v.id, impact: v.impact, where: v.nodes.slice(0, 5).map((n) => n.target.join(" ")) }));
    });
    await info.attach("axe.json", { body: JSON.stringify(faults), contentType: "application/json" });
    expect.soft(faults).toEqual([]);
    expect.soft(siteErrors).toEqual([]);
    expect(watch.badResponses).toEqual([]);
  });
}

test("J2a Google sign-up is offered on sign-up and log-in, beside the same trial", async ({ page }, info) => {
  await page.goto("/login");
  await expect(page.getByRole("button", { name: /google/i })).toBeEnabled();
  await page.goto("/signup");
  await expect(page.getByRole("button", { name: /google/i })).toBeEnabled();
  await page.getByRole("button", { name: /google/i }).scrollIntoViewIfNeeded();
  await shot(page, "J2a", info.project.name);
  const { body, status } = await statusOf(page, "/api/auth/providers");
  expect(status).toBe(200);
  expect(body).toContain('"google"');
});

/** Owner pages, by journey: the page asks for a login and keeps the way back; its data is refused. */
const OWNER_AREAS = [
  ["J3b", "job booking", ["/dashboard/inspections/new", "/dashboard/clients"], ["/api/inspections", "/api/clients"]],
  ["J4a", "site capture", ["/dashboard/field", "/dashboard/media"], ["/api/inspections", "/api/notifications"]],
  ["J5a", "reports", ["/dashboard/reports/new"], ["/api/reports"]],
  ["J6a", "invoicing", ["/dashboard/invoices/new", "/dashboard/quote"], ["/api/invoices"]],
  ["J7a", "payments", ["/dashboard/invoices/payments"], ["/api/invoices"]],
  ["J9a", "add-ons", ["/dashboard/addons"], ["/api/subscription"]],
] as const;

for (const [id, area, pages, apis] of OWNER_AREAS) {
  test(`${id} ${area}: a signed-out person gets the log-in page and no data`, async ({ page, watch }, info) => {
    for (const path of pages) {
      await page.goto(path);
      await expect(page).toHaveURL(new RegExp(`/login\\?callbackUrl=${encodeURIComponent(path)}`));
      await expect(page.locator('input[name="email"]')).toBeEditable();
    }
    await shot(page, id, info.project.name);
    for (const api of apis) {
      const { status, body } = await statusOf(page, api);
      expect(status, api).toBe(401);
      expect(JSON.parse(body).error.code, api).toBe("UNAUTHORIZED");
    }
    expect(watch.badResponses).toEqual([]);
  });
}

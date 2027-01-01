import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, shot, noSidewaysScroll } from "./read-only";

const RATE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "pw-out", "rate.json");
const RATE_LOCK = RATE_FILE + ".lck";
const MADE_UP_EMAIL = "qa.lane.b@carsi.com.au";

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function throttle() {
  fs.mkdirSync(path.dirname(RATE_FILE), { recursive: true });
  for (;;) {
    try {
      fs.writeFileSync(RATE_LOCK, "1", { flag: "wx" });
    } catch {
      await sleep(20 + Math.floor(Math.random() * 30));
      continue;
    }
    try {
      const now = Date.now();
      let stamps: number[] = [];
      try {
        stamps = JSON.parse(fs.readFileSync(RATE_FILE, "utf8"));
      } catch {
        stamps = [];
      }
      stamps = stamps.filter((t) => now - t < 1000);
      if (stamps.length < 5) {
        stamps.push(now);
        fs.writeFileSync(RATE_FILE, JSON.stringify(stamps));
        return;
      }
    } finally {
      try {
        fs.unlinkSync(RATE_LOCK);
      } catch {
        /* ignore */
      }
    }
    await sleep(40);
  }
}

async function goto(page: import("@playwright/test").Page, url: string) {
  await throttle();
  return page.goto(url, { waitUntil: "domcontentloaded" });
}

async function reload(page: import("@playwright/test").Page) {
  await throttle();
  return page.reload({ waitUntil: "domcontentloaded" });
}

function trialCreditNumbers(text: string): number[] {
  const found = new Set<number>();
  const patterns = [
    /(\d+)\s+inspection report credits/gi,
    /(\d+)\s+report credits/gi,
    /(\d+)\s+Inspection Reports\s*\(15-day trial\)/gi,
    /trial grants\s+(\d+)\s+report credits/gi,
    /(\d+)\s+credits,\s*once,\s*across the 15-day trial/gi,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) found.add(Number(m[1]));
  }
  return [...found];
}

async function findNzSwitch(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const nodes = [...document.querySelectorAll("a, button, select, [role=button], [role=link], [role=combobox], input, label")];
    const hits = nodes
      .map((el) => {
        const text = `${el.textContent || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""} ${el.getAttribute("href") || ""} ${el.getAttribute("name") || ""} ${el.id || ""}`.replace(/\s+/g, " ").trim();
        return { tag: el.tagName, text: text.slice(0, 160) };
      })
      .filter((x) => /new zealand|\bnz\b|country|region|nzd/i.test(x.text));
    return hits;
  });
}

async function visibleForm(page: import("@playwright/test").Page) {
  const email = page.locator('input[name="email"], input[type="email"]').first();
  const password = page.locator('input[name="password"], input[type="password"]').first();
  await expect(email).toBeVisible();
  await expect(password).toBeVisible();
  await expect(email).toBeEditable();
  await expect(password).toBeEditable();
}

async function pageErrorsClear(page: import("@playwright/test").Page) {
  const text = await page.locator("body").innerText();
  return text;
}

test.afterEach(async ({ page }, info) => {
  const row = info.title.split(" ")[0];
  try {
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined);
    await page.waitForTimeout(300);
    await shot(page, row, info.project.name);
  } catch {
    /* screenshot best-effort if the page already closed */
  }
});

test("J1a pricing trial to signup, refresh, form usable", async ({ page, watch }) => {
  await goto(page, "/pricing");
  await expect(page.getByRole("heading", { name: /pricing|plans/i }).first()).toBeVisible();
  await noSidewaysScroll(page);

  const trial = page.getByTestId("public-pricing-cta-trial");
  await expect(trial).toBeVisible();
  await Promise.all([
    page.waitForURL(/\/signup/, { timeout: 15000 }),
    trial.click({ force: true }),
  ]);
  await visibleForm(page);
  await noSidewaysScroll(page);

  await page.locator('input[name="name"]').fill("Lane B QA");
  await reload(page);
  await expect(page).toHaveURL(/\/signup/);
  await visibleForm(page);
  await expect(page.locator('input[name="confirmPassword"]')).toBeVisible();
  await expect(page.locator('input[name="confirmPassword"]')).toBeEditable();
  await noSidewaysScroll(page);

  await page.goBack();
  await page.waitForLoadState("domcontentloaded");
  await page.goForward();
  await page.waitForLoadState("domcontentloaded");
  await visibleForm(page);

  expect(watch.consoleErrors, watch.consoleErrors.join(" | ")).toEqual([]);
  expect(watch.badResponses, watch.badResponses.join(" | ")).toEqual([]);
});

test("J1b signup refuses bad email, mismatch, short password, nothing sent", async ({ page, watch }) => {
  await goto(page, "/signup");
  await visibleForm(page);

  const name = page.locator('input[name="name"]');
  const email = page.locator('input[name="email"]');
  const password = page.locator('input[name="password"]');
  const confirm = page.locator('input[name="confirmPassword"]');
  const terms = page.locator('input[type="checkbox"]').first();
  const submit = page.getByRole("button", { name: /create account/i });

  await name.fill("Lane B QA");
  if (await terms.isVisible()) await terms.check();

  await email.fill("not-an-email");
  await password.fill("twelve chars!!");
  await confirm.fill("twelve chars!!");
  await submit.click({ force: true });
  await sleep(400);
  const afterBadEmail = await pageErrorsClear(page);
  const emailInvalid = await email.evaluate((el: HTMLInputElement) => !el.checkValidity());
  const emailReason =
    emailInvalid ||
    /valid email|invalid email|enter .*email|email.*(invalid|required)|please enter/i.test(afterBadEmail);
  expect(emailReason, `bad email was not refused on the page: ${afterBadEmail.slice(0, 400)}`).toBeTruthy();

  await email.fill(MADE_UP_EMAIL);
  await password.fill("twelve chars!!");
  await confirm.fill("different pass");
  await submit.click({ force: true });
  await sleep(400);
  const afterMismatch = await pageErrorsClear(page);
  expect(
    /match|mismatch|do not match|don't match|same password/i.test(afterMismatch),
    `mismatched passwords had no clear reason: ${afterMismatch.slice(0, 500)}`,
  ).toBeTruthy();

  await password.fill("short");
  await confirm.fill("short");
  await submit.click({ force: true });
  await sleep(400);
  const afterShort = await pageErrorsClear(page);
  expect(
    /12|too short|at least|characters|short password/i.test(afterShort),
    `short password had no clear reason: ${afterShort.slice(0, 500)}`,
  ).toBeTruthy();

  await submit.dblclick({ force: true });
  await sleep(300);

  const writes = watch.blocked.filter((x) => /POST|PUT|PATCH|DELETE/i.test(x));
  expect(writes, `signup sent a write: ${writes.join(" | ")}`).toEqual([]);
  await noSidewaysScroll(page);
});

test("J1c New Zealand switch exists on pricing and signup", async ({ page }) => {
  await goto(page, "/pricing");
  const menu = page.getByRole("button", { name: /open menu/i });
  if (await menu.isVisible().catch(() => false)) await menu.click();
  const pricingHits = await findNzSwitch(page);
  await noSidewaysScroll(page);

  await goto(page, "/signup");
  const signupHits = await findNzSwitch(page);
  await noSidewaysScroll(page);

  expect(pricingHits, `pricing NZ controls: ${JSON.stringify(pricingHits)}`).not.toEqual([]);
  expect(signupHits, `signup NZ controls: ${JSON.stringify(signupHits)}`).not.toEqual([]);
});

test("J1d trial report credits promised are 10", async ({ page }) => {
  await goto(page, "/pricing");
  const pricingText = await page.locator("body").innerText();
  const pricingCredits = trialCreditNumbers(pricingText);
  await noSidewaysScroll(page);

  await goto(page, "/signup");
  const signupText = await page.locator("body").innerText();
  const signupCredits = trialCreditNumbers(signupText);
  await noSidewaysScroll(page);

  expect(pricingCredits, `pricing trial credits found: ${pricingCredits.join(",") || "none"}`).toContain(10);
  expect(signupCredits, `signup trial credits found: ${signupCredits.join(",") || "none"}`).toContain(10);
  expect(pricingCredits.every((n) => n === 10), `pricing also promises ${pricingCredits.join(",")}`).toBeTruthy();
  expect(signupCredits.every((n) => n === 10), `signup also promises ${signupCredits.join(",")}`).toBeTruthy();
});

test("J3a signed-out dashboard routes send to login and keep return path", async ({ page, watch }) => {
  const paths = ["/dashboard", "/dashboard/inspections", "/dashboard/reports", "/dashboard/invoices"];
  for (const p of paths) {
    await goto(page, p);
    await expect(page).toHaveURL(/\/login/);
    const url = new URL(page.url());
    const callback = url.searchParams.get("callbackUrl") || url.searchParams.get("returnTo") || url.searchParams.get("next") || "";
    expect(decodeURIComponent(callback), `${p} lost the way back: ${page.url()}`).toContain(p);
    await expect(page.getByRole("button", { name: /sign in/i })).toBeVisible();
    await noSidewaysScroll(page);

    await reload(page);
    await expect(page).toHaveURL(/\/login/);
    const after = new URL(page.url());
    const kept = after.searchParams.get("callbackUrl") || after.searchParams.get("returnTo") || "";
    expect(decodeURIComponent(kept), `${p} lost return path after refresh`).toContain(p);
  }
  expect(watch.badResponses, watch.badResponses.join(" | ")).toEqual([]);
});

test("J8a signed-out subscribe sends to login and would return to subscription", async ({ page }) => {
  await goto(page, "/subscribe");
  await expect(page).toHaveURL(/\/login/);
  const url = new URL(page.url());
  const callback = decodeURIComponent(url.searchParams.get("callbackUrl") || url.searchParams.get("returnTo") || "");
  expect(callback, `subscribe return path missing: ${page.url()}`).toMatch(/subscri/i);
  await expect(page.getByRole("button", { name: /sign in/i })).toBeVisible();
  await noSidewaysScroll(page);

  await reload(page);
  await expect(page).toHaveURL(/\/login/);
  const kept = decodeURIComponent(new URL(page.url()).searchParams.get("callbackUrl") || "");
  expect(kept).toMatch(/subscri/i);

  await page.goBack();
  await page.waitForLoadState("domcontentloaded");
  await goto(page, "/subscribe");
  await expect(page).toHaveURL(/\/login/);
});

test("J10 never-issued client links are invalid, no form, noindex", async ({ page }) => {
  const paths = [
    "/sign/never-issued-lane-b-final",
    "/capture/never-issued-lane-b-final",
    "/invite/never-issued-lane-b-final",
    "/invoices/public/never-issued-lane-b-final",
    "/portal/never-issued-lane-b-final",
  ];
  for (const p of paths) {
    await goto(page, p);
    await expect(page.locator("body")).toContainText(
      /not valid|invalid|not found|expired|unavailable|isn't valid|isn’t valid|too many requests/i,
      { timeout: 15000 },
    );
    const robots = (await page.locator('meta[name="robots"]').getAttribute("content")) || "";
    expect(robots.toLowerCase(), `${p} robots=${robots}`).toMatch(/noindex/);
    const text = await page.locator("body").innerText();
    expect(
      /too many requests/i.test(text),
      `${p} was rate-limited instead of saying the link is invalid: ${text.slice(0, 300)}`,
    ).toBeFalsy();
    expect(
      /not valid|invalid|not found|expired|unavailable|isn't valid|isn’t valid/i.test(text),
      `${p} did not say the link is unusable: ${text.slice(0, 300)}`,
    ).toBeTruthy();
    const fields = page.locator("form input:not([type=hidden]), form textarea, form select");
    await expect(fields, `${p} showed a form`).toHaveCount(0);
    await noSidewaysScroll(page);

    await reload(page);
    await expect(page.locator("body")).toContainText(
      /not valid|invalid|not found|expired|unavailable|isn't valid|isn’t valid|too many requests/i,
      { timeout: 15000 },
    );
    const robots2 = (await page.locator('meta[name="robots"]').getAttribute("content")) || "";
    expect(robots2.toLowerCase()).toMatch(/noindex/);
  }
});

test("J10z public invoice waits ten seconds without vendor sales or help assistant", async ({ page }) => {
  await goto(page, "/invoices/public/never-issued-lane-b-final");
  await sleep(10_000);
  const text = await page.locator("body").innerText();
  const margot = page.getByRole("button", { name: /margot|open margot|help assistant|chat/i });
  const assistantVisible =
    (await margot.count()) > 0 && (await margot.first().isVisible().catch(() => false));
  const named =
    /margot|help assistant|sales assistant|chat with us|ask how to create reports/i.test(text);
  expect(assistantVisible || named, `vendor assistant shown to client: ${text.slice(-400)}`).toBeFalsy();
  await noSidewaysScroll(page);
});

/**
 * Dashboard connected journey — overview → jobs → job detail → schedule → inbox.
 * @smoke
 */
import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { test, expect, type Locator, type Page } from "@playwright/test";
import {
  HOME_SEED_ATTENTION_ADDRESS,
  HOME_SEED_VISIT_ADDRESS,
  seedHomePage,
  type HomeSeed,
} from "../tests/helpers/seed-home-page";
import { AUTH_FILE } from "./auth-paths";
import { loginAs } from "./_helpers/auth";
import { seedV1ReferenceClaim } from "./_helpers/v1-reference-claim";

/**
 * The home page has answered: Today finished every read, none of them failed,
 * and it says something about the work. A page still loading, or one that could
 * not check a source, is not a pass.
 */
async function expectHomeReady(page: Page) {
  const today = page.getByRole("region", { name: "Today" });
  await expect(today).toBeVisible({ timeout: 20_000 });
  await expect(
    today
      .getByText(
        /not closed\.|draft or review\.|not paid\.|Missing: |Nothing needs you right now|Start the first job/,
      )
      .first(),
  ).toBeVisible({ timeout: 20_000 });
  await expect(today.locator('[aria-busy="true"]')).toHaveCount(0, {
    timeout: 20_000,
  });
  await expect(today.getByText(/Could not check/)).toHaveCount(0);
  return today;
}

/**
 * The Today card's height, and where the named parts sit inside it, all read in
 * one browser call. Separate reads let a notice that appears above the card in
 * between look like a part moving (RA-9222).
 */
async function todayLayout(today: Locator, names: string[]) {
  return today.evaluate((card, names) => {
    const frame = card.getBoundingClientRect();
    const parts: Record<string, { x: number; y: number; width: number }> = {};
    for (const name of names) {
      const part = card.querySelector(`[data-testid="today-${name}"]`);
      if (!part) throw new Error(`Today has no "${name}" part`);
      const box = part.getBoundingClientRect();
      parts[name] = { x: box.x - frame.x, y: box.y - frame.y, width: box.width };
    }
    return { height: frame.height, parts };
  }, names);
}

test.describe("Dashboard connected navigation @smoke", () => {
  // These two need the storage state e2e/auth.setup.ts writes, and auth.setup
  // can only log in through the test helper (ALLOW_TEST_HELPERS) or a real
  // account (E2E_USER_EMAIL + E2E_USER_PASSWORD). With neither, the run cannot
  // authenticate: production smoke runs --no-deps with no credentials, and
  // before this skip both tests failed with ENOENT on e2e/.auth/user.json.
  // A skip is not a pass: scripts/run-smoke.mjs fails the run unless the skip
  // is declared, with its reason, in scripts/ci/smoke-skip-manifest.json.
  test.skip(
    process.env.ALLOW_TEST_HELPERS !== "true" &&
      !(process.env.E2E_USER_EMAIL && process.env.E2E_USER_PASSWORD),
    "No way to authenticate: set E2E_USER_EMAIL/E2E_USER_PASSWORD or ALLOW_TEST_HELPERS=true",
  );

  test.use({ storageState: AUTH_FILE });

  test("overview pipeline links reach inspections and return", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expectHomeReady(page);

    // The jobs list's own link: it is there whether or not any job is open.
    await page.getByRole("link", { name: "All jobs" }).click();
    await expect(page).toHaveURL(/\/dashboard\/inspections\/?(\?|$)/, {
      timeout: 20_000,
    });
    await expect(
      page.getByRole("heading", { name: /^inspections$/i }),
    ).toBeVisible({ timeout: 15_000 });

    await page.getByRole("link", { name: /^overview$/i }).click();
    await expect(page).toHaveURL(/\/dashboard\/?$/);
  });

  test("inspections list exposes schedule and overview shortcuts", async ({
    page,
  }) => {
    await page.goto("/dashboard/inspections");
    await expect(
      page.getByRole("navigation", { name: "Related pages" }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Schedule" })).toBeVisible();
    await page.getByRole("link", { name: "Schedule" }).click();
    await expect(page).toHaveURL(/\/dashboard\/inspections\/schedule/);
    await expect(
      page.getByRole("heading", { name: /^job schedule$/i }),
    ).toBeVisible();
  });
});

test.describe("Owner dashboard full path @smoke", () => {
  test.skip(
    process.env.ALLOW_TEST_HELPERS !== "true",
    "Set ALLOW_TEST_HELPERS=true for owner journey with seeded job",
  );

  test("login → overview → open job → workflow back → schedule → inbox survives reload", async ({
    page,
  }) => {
    const inspectionId = `dash-journey-${Date.now()}`;
    await loginAs(page, "ADMIN");
    await seedV1ReferenceClaim(page, inspectionId);

    await page.goto("/dashboard");
    // The seeded job is open, so Today must say so.
    await expect((await expectHomeReady(page)).getByText(/not closed\./)).toBeVisible();

    await page.goto(`/dashboard/inspections/${inspectionId}`);
    await expect(
      page.getByRole("navigation", { name: "Job workflow" }),
    ).toBeVisible({ timeout: 20_000 });

    await page.goto(
      `/dashboard/inspections/${inspectionId}?tab=sketch`,
    );
    await expect(
      page.getByRole("tab", { name: /floor plan/i }),
    ).toHaveAttribute("aria-selected", "true");

    await page.goto(`/dashboard/inspections/${inspectionId}`);
    await expect(
      page.getByRole("region", { name: "Claim journey" }),
    ).toBeVisible({ timeout: 15_000 });

    await page.getByRole("link", { name: "All jobs" }).click();
    await expect(page).toHaveURL(/\/dashboard\/inspections/);

    await page.goto("/dashboard/inspections/schedule");
    await expect(
      page.getByRole("heading", { name: /^job schedule$/i }),
    ).toBeVisible();

    await page.goto("/dashboard/operations/completeness-inbox");
    await expect(
      page.getByRole("heading", { name: /^completeness inbox$/i }),
    ).toBeVisible();

    await page.reload();
    await expect(
      page.getByRole("heading", { name: /^completeness inbox$/i }),
    ).toBeVisible();

    await page.goto("/dashboard");
    await expectHomeReady(page);
  });
});

/**
 * RA-9200: what to do next is inside the first screen. Measured with the same
 * committed seed, account and panels (Simple mode, "Simple workspace" showing)
 * as the page before the change, commit e276b2fcd99e.
 */
test.describe("Home page opens on what to do next", () => {
  test.skip(
    process.env.ALLOW_TEST_HELPERS !== "true" || !process.env.DATABASE_URL,
    "Needs ALLOW_TEST_HELPERS=true and the server's own test DATABASE_URL",
  );

  // The seeded visit is an hour or so away, so run the browser's clock in a
  // zone where it is now about midday: the visit is then always later today.
  const offset = 12 - new Date().getUTCHours();
  test.use({
    locale: "en-AU",
    timezoneId: offset === 0 ? "Etc/UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`,
  });

  let seed: HomeSeed;
  test.beforeAll(async () => {
    const db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
    });
    try {
      seed = await seedHomePage(db, { tag: `e2e-${randomUUID()}`, now: new Date() });
    } finally {
      await db.$disconnect();
    }
  });

  for (const account of ["with work", "with nothing yet"]) {
    for (const [width, height] of [[390, 844], [1280, 900]]) {
      test(`nothing moves as Today loads, ${account}, ${width}x${height}`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        await loginAs(page, "ADMIN", {
          email: account === "with work" ? seed.owner.email : `e2e-empty-${randomUUID()}@home-seed.test`,
        });
        let answer = () => {};
        const held = new Promise<void>((resolve) => { answer = resolve; });
        for (const path of ["operations/appointments-calendar", "operations/completeness-inbox", "dashboard/home-counts"]) {
          await page.route(`**/api/${path}*`, async (route) => {
            await held;
            await route.continue();
          });
        }
        await page.goto("/dashboard");
        const today = page.getByRole("region", { name: "Today" });
        await expect(today.locator('[aria-busy="true"]')).toHaveCount(3, { timeout: 20_000 });
        // Each part's place in the card, and the card's height: one part may
        // not move another, nor the page below. The page frame's notices sit
        // above the card and load on their own.
        const places = async () => {
          const { height, parts } = await todayLayout(today, ["visit", "gaps", "counts"]);
          return [height, ...Object.values(parts).flatMap(({ x, y }) => [x, y])].map(Math.round);
        };
        const loading = await places();
        answer();
        await expectHomeReady(page);
        expect(await places()).toEqual(loading);
      });
    }
  }

  for (const { width, height, heightBefore } of [
    { width: 390, height: 844, heightBefore: 9145 },
    { width: 1280, height: 900, heightBefore: 4581 },
  ]) {
    test(`owner at ${width}x${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await loginAs(page, "ADMIN", { email: seed.owner.email });
      await page.goto("/dashboard");
      const today = await expectHomeReady(page);

      // Before any measuring: an empty or failed page is short too.
      await expect(today.getByText(HOME_SEED_VISIT_ADDRESS)).toBeVisible();
      await expect(today.getByText(HOME_SEED_ATTENTION_ADDRESS)).toBeVisible();
      await expect(page.getByRole("region", { name: "Simple workspace" })).toBeVisible();
      const addons = page.getByRole("region", { name: "Add-Ons" });
      await expect(addons.getByRole("listitem").first()).toBeVisible();
      const jobs = page.getByRole("heading", { name: "Open jobs" }).locator("xpath=../..");
      await expect(jobs.getByText(HOME_SEED_VISIT_ADDRESS)).toBeVisible();
      await expect(page.getByText("Overdue")).toBeVisible();

      const top = async (name: string) =>
        (await page.getByRole("heading", { name, exact: true }).evaluate(
          (el) => el.getBoundingClientRect().top + window.scrollY,
        ));
      expect(await top("Today")).toBeLessThan(844);
      expect(await top("Add-Ons")).toBeLessThan(1688);
      const size = await page.evaluate(() => ({
        height: document.documentElement.scrollHeight,
        // main scrolls by itself, so the document alone could hide an overflow.
        overflow: [document.documentElement, document.querySelector("main")!].map(
          (el) => el.scrollWidth - el.clientWidth,
        ),
      }));
      expect(size.height).toBeLessThanOrEqual(heightBefore * 0.4);
      expect(size.overflow).toEqual([0, 0]);
      // Nor may anything poke out of the card itself, which is inside the screen.
      const pastTheEdge = await today.evaluate((card) => {
        const edge = card.getBoundingClientRect().right - parseFloat(getComputedStyle(card).paddingRight);
        return [...card.querySelectorAll("a, button, p, li")]
          .filter((el) => el.getBoundingClientRect().right > edge + 1)
          .map((el) => el.textContent);
      });
      expect(pastTheEdge).toEqual([]);

      // Tabbing follows what is seen: down the page on a phone, down the left
      // column and then the right on a wide screen.
      await today.getByRole("link").first().focus();
      const visited: { text: string; column: number; y: number }[] = [];
      for (let i = await today.getByRole("link").count(); i > 0; i--) {
        visited.push(
          await today.evaluate((card) => {
            const link = document.activeElement as HTMLElement;
            if (!card.contains(link)) throw new Error("Tab left the card early");
            const box = link.getBoundingClientRect();
            const frame = card.getBoundingClientRect();
            return {
              text: link.textContent ?? "",
              column: box.left > frame.left + frame.width / 2 ? 1 : 0,
              y: Math.round(box.top + window.scrollY + document.querySelector("main")!.scrollTop),
            };
          }),
        );
        await page.keyboard.press("Tab");
      }
      expect(visited).toEqual(
        [...visited].sort((a, b) => a.column - b.column || a.y - b.y),
      );
      expect(new Set(visited.map((v) => v.text)).size).toBe(visited.length);
      expect(new Set(visited.map((v) => v.column)).size).toBe(width < 1024 ? 1 : 2);
    });
  }

  test("staff have work in both halves of the card on a wide screen", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await loginAs(page, "USER", { email: seed.staff.email });
    await page.goto("/dashboard");
    const today = await expectHomeReady(page);
    await expect(today.getByTestId("today-gaps")).toHaveCount(0);
    const { visit, counts } = (await todayLayout(today, ["visit", "counts"])).parts;
    expect(counts.x).toBeGreaterThan(visit.x + visit.width);
    expect(counts.y).toBe(visit.y);
    await expect(today.getByText(HOME_SEED_VISIT_ADDRESS)).toBeVisible();
    await expect(today.getByText(/inspections not closed/)).toBeVisible();
  });

  // Last in the file: it changes the seeded job.
  test("a missing detail's link leads to a screen that fixes it", async ({ page }) => {
    await loginAs(page, "ADMIN", { email: seed.owner.email });
    await page.goto("/dashboard");
    const today = await expectHomeReady(page);
    const job = `/dashboard/inspections/${seed.attentionJobId}`;

    // The customer cannot be linked on any screen yet, so Classify is offered.
    const need = today.getByRole("link", { name: new RegExp(HOME_SEED_ATTENTION_ADDRESS) });
    await expect(need).toContainText("Missing: Customer linked to job");
    await expect(need).toContainText("Classify");
    await need.click();
    await expect(page).toHaveURL(new RegExp(`${job}\\?tab=classification`), { timeout: 30_000 });
    await expect(page.getByText(/Record IICRC Category/)).toBeVisible({ timeout: 30_000 });

    await page.goto("/dashboard/operations/completeness-inbox");
    const addBaseline = page.getByRole("link", { name: "Add baseline" });
    await expect(addBaseline).toHaveCount(1, { timeout: 30_000 });
    await addBaseline.click();
    await expect(page).toHaveURL(new RegExp(`${job}/field#readings`), { timeout: 30_000 });
    const baseline = page.getByRole("button", { name: "Baseline ref" });
    await expect(baseline).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Monitoring point" })).toBeVisible();

    // It fixes the item, not only opens a form.
    await baseline.click();
    await page.getByRole("button", { name: "Wall - bathroom" }).click();
    await page.getByRole("button", { name: "9", exact: true }).click();
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(`/api/inspections/${seed.attentionJobId}/moisture`) && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: /save/i }).click();
    expect((await saved).ok()).toBe(true);
    await page.goto("/dashboard/operations/completeness-inbox");
    await expect(page.getByRole("link", { name: "Classify" }).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("link", { name: "Add baseline" })).toHaveCount(0);
  });
});

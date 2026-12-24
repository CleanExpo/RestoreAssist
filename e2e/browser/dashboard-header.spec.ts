import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { DEVELOPMENT_SESSION_COOKIE } from "../helpers/session-cookie";

// RA-9198: on a phone the sync badge squeezed the search box until its text
// spilled over the help icon. These measure the rendered header, because jsdom
// has no layout. All data is synthetic and every API call is intercepted.
const base = "http://127.0.0.1:3101";
const owner = { userId: "synthetic-a", organizationId: "synthetic-org", workspaceId: null, workspaceOwnerId: null };
const owner0 = { id: owner.userId, email: "synthetic.tester@example.test", name: "Synthetic Tester", organizationId: owner.organizationId, organizationScopeVerified: true, needsOnboarding: false };

async function open(page: Page, context: BrowserContext, ownerVerified: boolean, role: "ADMIN" | "USER") {
  const user = { ...owner0, role };
  const { encode } = createRequire(`${process.cwd()}/package.json`)("next-auth/jwt") as typeof import("next-auth/jwt");
  const cookie = await encode({ secret: "synthetic-local-browser-secret", token: { sub: user.id, role: user.role, organizationId: user.organizationId, needsOnboarding: false, setupCompletedAt: "2026-01-01T00:00:00.000Z", customExp: Math.floor(Date.now() / 1000) + 3600 } });
  await context.addCookies([{ name: DEVELOPMENT_SESSION_COOKIE, value: cookie, url: base }]);
  const replies: Record<string, object> = {
    "/api/auth/session": { user, expires: "2099-01-01T00:00:00.000Z" },
    "/api/auth/offline-context": { owner },
    "/api/user/profile": { profile: { ...user, businessName: "Synthetic Business", subscriptionStatus: "ACTIVE" } },
    "/api/clients": { clients: [] },
    "/api/user/experience-mode": { experienceMode: "APPRENTICE" },
    "/api/user/product-tour": { dismissed: true },
    "/api/onboarding/first-run": { dismissed: true, allComplete: true, steps: [] },
    "/api/billing/trial-status": { data: { lifetimeAccess: true, daysRemaining: 1 } },
    "/api/user/trial-status": { lifetimeAccess: true, subscriptionStatus: "ACTIVE" },
  };
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    if (url.pathname === "/api/auth/offline-context" && !ownerVerified) return route.fulfill({ status: 403, json: { error: "Unavailable" } });
    return route.fulfill({ json: replies[url.pathname] ?? {} });
  });
  await page.goto("/dashboard/clients");
}

/** Report failed saves the way the inspection form does, so the badge shows its longest label. */
async function failDrafts(page: Page, count: number) {
  await page.evaluate(({ total, userId }) => {
    for (let i = 0; i < total; i++) {
      window.dispatchEvent(new CustomEvent("restoreassist-draft-save-status", { detail: { ok: false, inspectionId: `synthetic-${i}`, formKey: `form-${i}`, userId } }));
    }
  }, { total: count, userId: owner.userId });
}

/**
 * Every way the header can be broken at this width, in words. The width is passed in because a
 * mobile page that overflows zooms out, and window.innerWidth then grows with the overflow.
 */
async function problems(page: Page, technician: boolean, width: number) {
  return page.evaluate(({ tech, screen }) => {
    const header = document.querySelector("header:has([aria-label='Account and workspace'])");
    if (!header) return ["header not found"];
    const out: string[] = [];
    const action = tech ? "a[aria-label='Field Mode']" : "[aria-label='Open search']";
    const boxes = ["[aria-label='Open menu']", action, "[aria-label='Search help']", "[role='status']", "[aria-label='Account and workspace']"]
      .flatMap((selector) => {
        const el = header.querySelector<HTMLElement>(selector);
        const box = el?.getBoundingClientRect();
        // The menu button is hidden on desktop; everything else must be there.
        if (!el || !box || box.width === 0 || !box.height || getComputedStyle(el).visibility !== "visible") return selector.includes("menu") && window.matchMedia("(min-width: 48rem)").matches ? [] : (out.push(`${selector} is not visible`), []);
        if (el.scrollWidth > el.clientWidth + 1) out.push(`${selector} text spills out`);
        if (box.left < 0 || box.right > screen) out.push(`${selector} is off the screen`);
        return [{ selector, box }];
      });
    const search = boxes.find((b) => b.selector === action);
    if (search && search.box.width < 44) out.push(`search is only ${Math.round(search.box.width)} px wide`);
    for (let i = 1; i < boxes.length; i++) {
      if (boxes[i - 1].box.right > boxes[i].box.left) out.push(`${boxes[i - 1].selector} overlaps ${boxes[i].selector}`);
    }
    if (document.documentElement.scrollWidth > screen) out.push("the page scrolls sideways");
    return out;
  }, { tech: technician, screen: width });
}

for (const [label, ownerVerified, role] of [["Sync status unavailable", false, "ADMIN"], ["Synced", true, "ADMIN"], ["128 drafts not saved", true, "ADMIN"], ["Sync status unavailable", false, "USER"], ["128 drafts not saved", true, "USER"]] as const) {
  test(`the ${role} header fits at every width while the badge says "${label}"`, async ({ page, context }, info) => {
    await open(page, context, ownerVerified, role);
    if (label.includes("drafts")) {
      await expect(page.getByRole("status", { name: "Sync status: Synced", exact: true })).toBeVisible();
      await failDrafts(page, 128);
    }
    await expect(page.getByRole("status", { name: `Sync status: ${label}`, exact: true })).toBeVisible();
    const found: Record<string, string[]> = {};
    for (const width of [320, 360, 390, 640, 767, 768, 1023, 1024, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      // Wait for responsive layout and its finite transitions before measuring.
      await page.evaluate(async () => {
        await document.fonts.ready;
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        await frame();
        await frame();
        const header = document.querySelector("header:has([aria-label='Account and workspace'])");
        if (!header) throw new Error("Dashboard header missing");
        const active = document.getAnimations().filter(a => {
          const target = (a.effect as KeyframeEffect | null)?.target;
          return target instanceof Element && (target.contains(header) || header.contains(target))
            && a.playState === "running" && Number.isFinite(a.effect?.getComputedTiming().endTime);
        });
        await Promise.all(active.map(a => a.finished));
        await frame();
      });
      const now = await problems(page, role === "USER", width);
      if (now.length) found[width] = now;
      await page.locator("header").first().screenshot({ path: info.outputPath(`header-${width}.png`) });
    }
    expect(found).toEqual({});
    // At the last, widest size there is room, so the control must show its words, not only its icon.
    const header = page.locator("header").first();
    const words = role === "USER" ? header.getByRole("link", { name: "Field Mode" }).getByText("Field Mode") : header.getByRole("button", { name: "Open search" }).getByText("Search reports, clients...");
    await expect(words).toBeVisible();
  });
}

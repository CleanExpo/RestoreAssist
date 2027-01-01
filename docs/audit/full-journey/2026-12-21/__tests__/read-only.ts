import path from "node:path";
import { fileURLToPath } from "node:url";
import { test as base, expect, type Page } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Production fixture. Every request that is not GET or HEAD is stopped in the browser and
 * recorded, so no step here can sign up, pay, send a message or write a row.
 * Page problems (console errors, 5xx answers) are recorded beside it.
 */
export type Watch = { blocked: string[]; consoleErrors: string[]; badResponses: string[] };

/**
 * PLANT=robots|field|write|return breaks the page in the browser only, to prove that each
 * passing check goes red for its own reason.
 */
function plantFault(kind: string) {
  let sent = false;
  setInterval(() => {
    if (kind === "robots") document.querySelector('meta[name="robots"]')?.setAttribute("content", "index, follow");
    if (kind === "field") document.querySelector('input[name="confirmPassword"]')?.setAttribute("readonly", "");
    if (kind === "write" && !sent && location.pathname === "/signup") {
      sent = true;
      fetch("/api/auth/register", { method: "POST" }).catch(() => undefined);
    }
    if (kind === "return" && location.pathname === "/login" && location.search)
      history.replaceState(null, "", "/login");
  }, 20);
}

export const test = base.extend<{ watch: Watch }>({
  watch: [
    async ({ context, page }, use, info) => {
      const watch: Watch = { blocked: [], consoleErrors: [], badResponses: [] };
      await context.route("**/*", (route) => {
        const r = route.request();
        if (r.method() === "GET" || r.method() === "HEAD") return route.continue();
        const u = new URL(r.url());
        watch.blocked.push(`${r.method()} ${u.origin}${u.pathname}`);
        return route.abort("blockedbyclient");
      });
      if (process.env.PLANT) await context.addInitScript(plantFault, process.env.PLANT);
      page.on("console", (m) => {
        // A stopped write logs its own error; that is this fixture, not the site.
        if (m.type() === "error" && !m.text().includes("ERR_BLOCKED_BY_CLIENT"))
          watch.consoleErrors.push(m.text().slice(0, 300));
      });
      page.on("pageerror", (e) => watch.consoleErrors.push(`pageerror: ${e.message.slice(0, 300)}`));
      page.on("response", (r) => {
        if (r.status() >= 500) watch.badResponses.push(`${r.status()} ${new URL(r.url()).pathname}`);
      });
      await use(watch);
      await info.attach("watch.json", { body: JSON.stringify(watch), contentType: "application/json" });
    },
    { auto: true },
  ],
});

export async function shot(page: Page, id: string, device: string) {
  const lane = process.env.LANE || "lane-a";
  await page.screenshot({
    path: path.join(process.env.AUDIT_DIR || path.join(here, ".."), "evidence", lane, `${id}-${device}.jpg`),
    type: "jpeg",
    quality: 55,
  });
}

export async function noSidewaysScroll(page: Page) {
  const extra = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(extra, "page scrolls sideways").toBeLessThanOrEqual(1);
}

export { expect };

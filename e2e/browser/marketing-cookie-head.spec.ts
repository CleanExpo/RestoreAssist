import { expect, test } from "@playwright/test";

test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

for (const path of ["/", "/report-check", "/signup"]) {
  test("no transient campaign cookie before permission on " + path, async ({ browser, baseURL }) => {
    const protocol = new URL(baseURL ?? "http://invalid.example");
    test.skip(!["127.0.0.1", "localhost"].includes(protocol.hostname), "Only run against the isolated local app");
    const context = await browser.newContext({ serviceWorkers: "block", storageState: { cookies: [], origins: [] } });
    try {
      await context.routeWebSocket("**/*", (route) => route.close());
      await context.route("**/*", (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() !== "GET" || url.origin !== protocol.origin) return route.abort();
        if (url.pathname === "/api/auth/session") return route.fulfill({ json: {} });
        if (url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/health")) return route.abort();
        return route.continue();
      });
      await context.addInitScript(() => {
        const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
        if (!descriptor?.set || !descriptor.get) throw new Error("Cannot observe document.cookie");
        const writes: string[] = [];
        Object.defineProperty(window, "__campaignWrites", { value: writes });
        Object.defineProperty(Document.prototype, "cookie", {
          ...descriptor,
          set(value: string) {
            if (/^(?:ra_ft|ra_marketing)=\s*[^; ]/.test(value)) writes.push(value);
            descriptor.set!.call(this, value);
          },
        });
      });
      const page = await context.newPage();
      await page.goto(new URL(path + "?utm_source=unconsented", protocol).href, { waitUntil: "domcontentloaded" });
      const panel = page.getByRole("region", { name: "Marketing cookies" });
      const allow = panel.getByRole("button", { name: "Allow marketing cookies" });
      await expect(allow).toBeEnabled();
      const writes = () => page.evaluate(() => (window as Window & { __campaignWrites?: string[] }).__campaignWrites);
      expect(await writes()).toEqual([]);
      expect((await context.cookies()).filter(({ name }) => name === "ra_ft" || name === "ra_marketing")).toEqual([]);
      await allow.click();
      await expect(panel.getByRole("status")).toHaveText("Marketing cookies are on.");
      expect((await writes())?.some((cookie) => cookie.startsWith("ra_ft="))).toBe(true);
    } finally {
      await context.close();
    }
  });
}

test("report and trial remain clear without JavaScript", async ({ browser, baseURL }) => {
  const origin = new URL(baseURL ?? "http://invalid.example");
  test.skip(!["127.0.0.1", "localhost"].includes(origin.hostname), "Only run against the isolated local app");
  const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: "block" });
  try {
    await context.route("**/*", (route) => {
      const req = route.request();
      return req.method() === "GET" && new URL(req.url()).origin === origin.origin ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    await page.goto(new URL("/report-check", origin).href);
    await expect(page.getByText(/clear this site’s cookies in your browser/i)).toBeVisible();
    await page.goto(new URL("/start?ref=report_check", origin).href);
    await expect(page).toHaveURL(new URL("/signup?ref=report_check", origin).href);
    await expect(page.getByText(/15 days and 10 report credits/i)).toBeVisible();
    await expect(page.getByText(/JavaScript is required to start/i)).toBeVisible();
  } finally {
    await context.close();
  }
});

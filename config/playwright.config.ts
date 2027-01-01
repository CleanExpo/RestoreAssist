import { defineConfig, devices } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_ORIGIN, LOCAL_PORT } from "../e2e/helpers/local-origin";

const configDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(configDir, "..");

/**
 * Playwright Configuration for RestoreAssist E2E Tests
 * @see https://playwright.dev/docs/test-configuration
 */
export default defineConfig({
  testDir: path.join(repoRoot, "e2e"),
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [
    ["html", { outputFolder: path.join(repoRoot, "playwright-report") }],
    ["list"],
  ],
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || LOCAL_ORIGIN,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  // RA-7648: e2e/walkthrough/ has its own config (walkthrough.config.ts) and its
  // recorder throws at import for any non-local base URL. Playwright loads every
  // file before --grep filters, so one walkthrough import stopped the production
  // smoke with zero tests run. A project-level testIgnore replaces any top-level
  // one, so each project below carries both patterns.
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts/ },
    {
      name: "chromium",
      testIgnore: [/auth\.setup\.ts/, /walkthrough\//, /one-setup-path\//, /offline-cold-start\//, /report-canary\//, /journeys\//],
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
    },
    {
      name: "mobile-chrome",
      testIgnore: [/auth\.setup\.ts/, /walkthrough\//, /one-setup-path\//, /offline-cold-start\//, /report-canary\//, /journeys\//],
      grep: /@smoke/,
      use: { ...devices["Pixel 5"] },
      dependencies: ["setup"],
    },
    {
      name: "tablet-chrome",
      testIgnore: [/auth\.setup\.ts/, /walkthrough\//, /one-setup-path\//, /offline-cold-start\//, /report-canary\//, /journeys\//],
      grep: /@smoke/,
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 820, height: 1180 },
        isMobile: true,
        hasTouch: true,
      },
      dependencies: ["setup"],
    },
  ],
  webServer: process.env.PLAYWRIGHT_BASE_URL
    ? undefined
    : {
        // RA-8755: E2E_SERVER=prod serves the production build the workflow made
        // (`next build` once, then `next start` per run), so no first request
        // pays for on-demand compilation. Unset, it keeps `next dev` for local work.
        command: process.env.E2E_SERVER === "prod" ? "npm run start" : "npm run dev",
        url: LOCAL_ORIGIN,
        // `next dev` and `next start` listen on PORT (UNI-3468: E2E_PORT, default 3000).
        env: { PORT: LOCAL_PORT },
        reuseExistingServer: !process.env.CI,
        timeout: 180_000,
        cwd: repoRoot,
      },
});

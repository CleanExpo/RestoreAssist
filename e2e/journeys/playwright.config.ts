import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// full-journey-audit (~/.claude/skills/full-journey-audit): every journey runs
// on desktop (1440), tablet (768) and phone (390). Run from the repo root. Each verifier writes its own
// evidence folder; config/playwright.config.ts ignores this folder.
const baseURL = process.env.BASE_URL || "http://localhost:3000";
const verifier = process.env.VERIFIER || "claude";
const auditDir = process.env.AUDIT_DIR || "audit/2026-12-21";
const out = path.resolve(process.cwd(), auditDir, "evidence", verifier);

export default defineConfig({
  testDir: ".",
  retries: 0, // a flake is a defect, never a retry-to-green
  workers: 1,
  timeout: 180_000,
  outputDir: path.join(out, "test-results"),
  reporter: [
    ["list"],
    ["json", { outputFile: path.join(out, "results.json") }],
  ],
  use: { baseURL, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "tablet",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 768, height: 1024 },
        isMobile: true,
        hasTouch: true,
      },
    },
    {
      name: "phone",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
});

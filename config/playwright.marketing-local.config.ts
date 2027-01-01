import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const baseURL = "http://127.0.0.1:3158";

export default defineConfig({
  testDir: "../e2e/browser",
  testMatch: "marketing-cookie-head.spec.ts",
  workers: 1,
  use: { baseURL, browserName: "chromium" },
  webServer: {
    command: "npx --no-install next start --hostname 127.0.0.1 --port 3158",
    url: baseURL + "/report-check",
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    reuseExistingServer: false,
    timeout: 60_000,
  },
});

import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import round1 from "../../2026-12-21/__tests__/playwright.config";

// Round 2 (UNI-4148): round 1's rows and the new ones, in one run. LANE has no default, so a run cannot
// overwrite committed evidence by accident; read-only.ts puts the screenshots in the same folder.
const here = path.dirname(fileURLToPath(import.meta.url));
const lane = process.env.LANE;
if (!lane) throw new Error("set LANE to a new evidence folder name");
process.env.AUDIT_DIR = path.join(here, "..");

export default defineConfig({
  ...round1,
  testDir: "../..",
  testMatch: ["2026-12-21/__tests__/production.spec.ts", "2026-12-22/__tests__/round2.spec.ts"],
  // Two at a time: the site limits visits per address, and that limit is itself an open question (UNI-4187).
  workers: 2,
  reporter: [["list"], ["json", { outputFile: `../evidence/${lane}/results.json` }]],
});

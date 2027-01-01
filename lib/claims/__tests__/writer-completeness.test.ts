/**
 * RA-8899 spec §24.3: the writer list is complete by construction.
 *
 * Every route under app/ that reaches a model or deducts credit must either run
 * the claim-type writer guard (WRITER_ROUTES) or be on the exempt list below
 * with a reason. The bench found the hand-kept list incomplete twice; this
 * check is what stops a third miss.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { WRITER_ROUTES } from "@/lib/claims/writer-guard";

const ROOT = path.resolve(__dirname, "../../..");

/** A route that imports any of these reaches a model or deducts credit. */
const AI_OR_CREDIT =
  /["']@\/lib\/(?:services\/ai|services\/weakness-detection|anthropic|ai-provider)(?:["'/])|\bdeductCreditsAndTrackUsage\b|\bdeductBulkCredits\b/;

/** Routes that reach a model or credit but write no claim-type narrative. */
const EXEMPT: Record<string, string> = {
  "app/api/ai/auto-classify-photo/[photoId]/route.ts":
    "classifies one photo; writes no report narrative",
  "app/api/analytics/narrative/route.ts":
    "organisation analytics summary, not a claim report",
  "app/api/chatbot/route.ts": "help chat, not a claim report",
  "app/api/claims/analyze-batch/route.ts":
    "claims portfolio analysis, not a report writer",
  "app/api/workspace/provider-connections/route.ts":
    "tests a workspace AI key; writes nothing",
  "app/api/support/tickets/route.ts": "support ticket triage",
  "app/api/support/tickets/[id]/draft/route.ts": "support reply draft",
  "app/api/vision/extract-reading/route.ts":
    "reads a meter value from a photo; no narrative",
  "app/api/inspections/[id]/classify/route.ts":
    "inspection flow; the inspection picker and its field maps own the claim type (RA-8284)",
  "app/api/inspections/[id]/generate-scope/route.ts":
    "inspection flow; the inspection picker and its field maps own the claim type (RA-8284)",
  "app/api/inspections/[id]/group-readings/route.ts":
    "groups moisture readings; no narrative",
  "app/api/inspections/[id]/photos/[photoId]/classification-review/route.ts":
    "photo classification review; no narrative",
  "app/api/inspections/[id]/report-prefill/route.ts":
    "imports only the jurisdiction helpers; no model call",
  "app/api/inspections/[id]/sketches/import-from-image/route.ts":
    "reads a floor plan image; no narrative",
  "app/api/interviews/[id]/suggest-next/route.ts":
    "interview flow, which offers no biohazard interview type",
  "app/api/interviews/[id]/validate/route.ts":
    "interview flow, which offers no biohazard interview type",
  "app/api/reports/[id]/route.ts":
    "imports only the jurisdiction helpers; no model call",
  "app/api/reports/upload/route.ts":
    "extracts fields from an uploaded PDF; writes no narrative",
  "app/api/reports/generate-question/route.ts":
    "reached only from the inspections flow; filed with the biohazard writers card (spec §24.3)",
  "app/api/reports/initial-entry/route.ts":
    "creates the report and deducts its creation credit; numbers it through the registry",
  "app/api/integrations/oauth/[provider]/jobs/route.ts":
    "brings a job in as a report and deducts its creation credit; writes no narrative",
  "app/api/reports/[id]/duplicate/route.ts":
    "copies a report; numbers it through the registry",
  "app/api/reports/bulk-duplicate/route.ts":
    "copies reports; numbers them through the registry",
  "app/api/pilot/adjuster-session/route.ts":
    "pilot adjuster session credit; writes no report narrative",
  "app/api/integrations/oauth/[provider]/jobs/route.ts":
    "imports external jobs as reports and charges each one (founder ruling R9); writes no report narrative",
};

function routeFiles(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) routeFiles(full, out);
    else if (name === "route.ts") out.push(full);
  }
}

function aiOrCreditRoutes(): string[] {
  const files: string[] = [];
  routeFiles(path.join(ROOT, "app"), files);
  return files
    .filter((f) => AI_OR_CREDIT.test(readFileSync(f, "utf8")))
    .map((f) => path.relative(ROOT, f).split(path.sep).join("/"))
    .sort();
}

describe("claim-type writer list completeness", () => {
  it("every AI or credit route is a guarded writer or exempt with a reason", () => {
    const routes = aiOrCreditRoutes();
    expect(routes.length).toBeGreaterThan(10);
    const writers = new Set<string>(WRITER_ROUTES);
    const unlisted = routes.filter((r) => !writers.has(r) && !(r in EXEMPT));
    expect(unlisted).toEqual([]);
  });

  it("every listed writer exists and calls the guard", () => {
    for (const route of WRITER_ROUTES) {
      const full = path.join(ROOT, route);
      expect(existsSync(full), route).toBe(true);
      expect(readFileSync(full, "utf8"), route).toMatch(
        /\b(?:refuseUnavailableClaimWriter|unavailableClaimWriterProfile)\(/,
      );
    }
  });

  it("no route is both a writer and exempt", () => {
    for (const route of WRITER_ROUTES) expect(EXEMPT[route]).toBeUndefined();
  });

  it("removing one writer entry is caught (positive control)", () => {
    const routes = aiOrCreditRoutes();
    const writers = new Set<string>(WRITER_ROUTES);
    writers.delete("app/api/reports/[id]/synopsis/route.ts");
    const unlisted = routes.filter((r) => !writers.has(r) && !(r in EXEMPT));
    expect(unlisted).toEqual(["app/api/reports/[id]/synopsis/route.ts"]);
  });
});

/**
 * RA-8899 PR2 (Phill's ruling, 05/12/2026): a saved job's claim type is fixed.
 * claimTypeChangeRefusal() is the one check; this file proves the rule and
 * that every API route taking hazardType from a request either calls it or is
 * a named create-only route with no report update at all.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CLAIM_TYPE_FIXED_MESSAGE,
  claimTypeChangeRefusal,
} from "@/lib/claims/claim-profiles";

const ROOT = join(__dirname, "..", "..", "..");

describe("claimTypeChangeRefusal", () => {
  it("passes a request that leaves the claim type out", () => {
    expect(claimTypeChangeRefusal("Biohazard", undefined)).toBeNull();
  });

  it("passes a request that repeats the stored claim type", () => {
    expect(claimTypeChangeRefusal("Biohazard", "Biohazard")).toBeNull();
    expect(claimTypeChangeRefusal("Water", " Water ")).toBeNull();
    expect(claimTypeChangeRefusal(null, null)).toBeNull();
  });

  it("refuses any change, in either direction", () => {
    expect(claimTypeChangeRefusal("Biohazard", "Water")).toBe(CLAIM_TYPE_FIXED_MESSAGE);
    expect(claimTypeChangeRefusal("Water", "Biohazard")).toBe(CLAIM_TYPE_FIXED_MESSAGE);
    expect(claimTypeChangeRefusal("Water", "Fire")).toBe(CLAIM_TYPE_FIXED_MESSAGE);
    expect(claimTypeChangeRefusal("Biohazard", null)).toBe(CLAIM_TYPE_FIXED_MESSAGE);
    expect(claimTypeChangeRefusal(null, "Biohazard")).toBe(CLAIM_TYPE_FIXED_MESSAGE);
    expect(claimTypeChangeRefusal("Water", 7)).toBe(CLAIM_TYPE_FIXED_MESSAGE);
  });
});

/** Request-derived claim type: body.hazardType, data?.hazardType, or a field
 * map entry naming the "hazardType" column. */
const TAKES_CLAIM_TYPE =
  /\b(?:body|data|input|parsed|payload|values|updates?)\??\.hazardType\b|:\s*["']hazardType["']/;

/** Routes that create or read reports and never update one, each with its reason. */
const NEVER_UPDATES: Record<string, string> = {
  "app/api/reports/route.ts":
    "POST creates a new report; the claim type is chosen there, not changed",
  "app/api/analytics/export/route.ts":
    "POST reads reports into a file; the claim type is which ones to include",
};

function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== "__tests__") out.push(...routeFiles(full));
    } else if (name === "route.ts") {
      out.push(full);
    }
  }
  return out;
}

describe("every route that takes a claim type from a request keeps it fixed", () => {
  const takers = routeFiles(join(ROOT, "app", "api"))
    .filter((f) => TAKES_CLAIM_TYPE.test(readFileSync(f, "utf8")))
    .map((f) => relative(ROOT, f));

  it("finds the report update routes (positive control)", () => {
    expect(takers).toContain("app/api/reports/[id]/route.ts");
    expect(takers).toContain("app/api/reports/[id]/sections/route.ts");
  });

  it("each one calls claimTypeChangeRefusal() or is named as never updating a report", () => {
    const unguarded = takers.filter((f) => {
      if (NEVER_UPDATES[f]) return false;
      return !readFileSync(join(ROOT, f), "utf8").includes("claimTypeChangeRefusal(");
    });
    expect(unguarded).toEqual([]);
  });

  it("the routes named as never updating a report don't", () => {
    for (const f of Object.keys(NEVER_UPDATES)) {
      const src = readFileSync(join(ROOT, f), "utf8");
      expect(src, f).not.toMatch(/\.report\.(update|updateMany|upsert)\(/);
    }
  });
});

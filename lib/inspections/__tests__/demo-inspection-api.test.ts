import { describe, expect, it } from "vitest";
import { getDemoInspectionApiBody } from "@/lib/inspections/demo-inspection-api";
import { DEMO_INSPECTION_ID } from "@/lib/inspections/demo-inspection";

describe("getDemoInspectionApiBody", () => {
  it("returns null for non-demo ids", () => {
    expect(getDemoInspectionApiBody("other-job", "sketches", "user-a")).toBeNull();
  });

  it("returns sketches envelope", () => {
    expect(getDemoInspectionApiBody(DEMO_INSPECTION_ID, "sketches", "user-a")).toEqual({
      sketches: [],
    });
  });

  it("returns claim-context with completeness pack", () => {
    const body = getDemoInspectionApiBody(DEMO_INSPECTION_ID, "claim-context", "user-a") as {
      data: { context: { claimType: string }; completeness: unknown };
    };
    expect(body.data.context.claimType).toBe("water_damage");
    expect(body.data.completeness).toBeTruthy();
  });
});

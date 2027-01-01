import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { DEMO_INSPECTION_ID } from "@/lib/inspections/demo-inspection";

describe("assertInspectionAssignedWrite on the demo job", () => {
  it("limits child writes to the demo job, never an open filter", async () => {
    const result = await assertInspectionAssignedWrite(
      { user: { id: "user-a" } } as never,
      DEMO_INSPECTION_ID,
    );
    if (!result.ok) throw new Error("expected the demo job to be allowed");
    expect(result.data.childInspectionFilter).toEqual({ id: DEMO_INSPECTION_ID });
    expect(result.data.inspectionManyWhere).toEqual({ id: DEMO_INSPECTION_ID });
  });
});

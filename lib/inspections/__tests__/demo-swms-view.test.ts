import { describe, it, expect } from "vitest";
import { buildDemoSwmsView } from "@/lib/inspections/demo-swms-view";

describe("buildDemoSwmsView", () => {
  it("returns a draft without touching Prisma", async () => {
    const view = await buildDemoSwmsView({
      user: { id: "user-demo-test" },
    });
    expect(view.exists).toBe(false);
    expect(view.draft?.hazards.length).toBeGreaterThan(0);
    expect(view.unreadable).toBe(false);
    expect(view.outOfDate).toBe(false);
    expect(view.canEdit).toBe(true);
  });
});
import { describe, expect, it } from "vitest";
import { buildScheduledVisit, VISIT_PURPOSES } from "../visit";

describe("buildScheduledVisit", () => {
  it("names the purpose in the title and needs no field form data", () => {
    const v = buildScheduledVisit({ date: "2026-12-09", startTime: "09:00", purpose: "equipment_removal" });
    expect(v.title).toBe("Return visit: equipment removal");
    expect(v.requiresFieldForm).toBe(false);
    expect(v.reminder).toMatchObject({ channel: "in_app", notifiesClient: false, dueOn: "2026-12-08" });
  });

  it("offers the return-visit purposes the job needs", () => {
    expect(Object.keys(VISIT_PURPOSES)).toEqual(
      expect.arrayContaining(["equipment_removal", "sealing", "after_photos", "claim_finalisation"]),
    );
  });

  it("refuses an unknown purpose or a malformed date", () => {
    expect(() => buildScheduledVisit({ date: "2026-12-09", startTime: "09:00", purpose: "x" as never })).toThrow();
    expect(() => buildScheduledVisit({ date: "9/12/2026", startTime: "09:00", purpose: "sealing" })).toThrow();
  });
});

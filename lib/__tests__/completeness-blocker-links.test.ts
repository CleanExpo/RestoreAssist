import { describe, expect, it } from "vitest";
import {
  completenessBlockerAction,
  completenessBlockerHasFix,
  completenessBlockerHref,
  completenessBlockerLabel,
} from "../dashboard/completeness-blocker-links";

describe("completenessBlockerHref", () => {
  it("deep-links each blocker to the right inspection tab", () => {
    const id = "insp-1";
    expect(completenessBlockerHref(id, "s500")).toContain(
      "tab=classification",
    );
    expect(completenessBlockerHref(id, "photos")).toContain("tab=photos");
  });

  it("does not send date of loss to the insurer tab, which has no date field (RA-8337)", () => {
    expect(completenessBlockerHref("insp-1", "loss_date")).toBe(
      "/dashboard/inspections/insp-1",
    );
    expect(completenessBlockerHasFix("loss_date")).toBe(false);
  });

  it("offers no fix for a missing customer: no screen links one to a job yet", () => {
    expect(completenessBlockerHasFix("client")).toBe(false);
    expect(completenessBlockerHref("insp-1", "client")).toBe(
      "/dashboard/inspections/insp-1",
    );
    expect(completenessBlockerAction("client")).toBe("Open job");
  });

  it.each(["baseline", "monitoring"])(
    "sends %s to the field page's readings, the form that can mark one",
    (id) => {
      expect(completenessBlockerHasFix(id)).toBe(true);
      expect(completenessBlockerHref("insp-1", id)).toBe(
        "/dashboard/inspections/insp-1/field#readings",
      );
    },
  );

  it("labels and actions are human readable", () => {
    expect(completenessBlockerLabel("loss_date")).toMatch(/loss/i);
    expect(completenessBlockerAction("photos")).toMatch(/photo/i);
  });
});

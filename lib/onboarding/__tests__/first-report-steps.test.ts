import { describe, expect, it } from "vitest";
import { firstReportSteps } from "../first-report-steps";
import { BASIC_REPORT_PATH } from "@/lib/signup-pricing-honesty";

describe("first report checklist", () => {
  it("is three steps and opens a sample report when one exists", () => {
    const steps = firstReportSteps({
      id: "rep_sample",
      title: "Sample Water Damage Assessment",
    });
    expect(steps).toHaveLength(3);
    expect(steps[0].href).toBe("/dashboard/reports/rep_sample");
    expect(steps[0].body).toContain("Sample Water Damage Assessment");
    expect(steps[0].body).toContain("Parramatta");
    expect(steps[2].title).toBe("Create your first report");
    expect(steps[2].href).toBe(BASIC_REPORT_PATH);
  });

  it("starts a new job when there is no sample", () => {
    const steps = firstReportSteps(null);
    expect(steps[0].href).toBe("/dashboard/inspections/new");
    expect(steps[0].title).toBe("Open the job");
  });
});

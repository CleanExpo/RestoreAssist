import { describe, expect, it } from "vitest";
import {
  meterBrandToVendor,
  meterPhotoChecks,
  meterUnitToRecordUnit,
} from "../meter-photo-checks";

const full = {
  confidence: "high" as const,
  rawText: "18.5% WME",
  deviceVendor: "Protimeter",
  deviceModel: null,
  extractedValue: 18.5,
  recordUnit: "WME" as const,
  enteredValue: "18.5",
  material: "timber",
};

const failed = (input: Parameters<typeof meterPhotoChecks>[0]) =>
  meterPhotoChecks(input)
    .filter((c) => !c.passed)
    .map((c) => c.questionId);

describe("meter-photo checks", () => {
  it("passes a photo that carried everything", () => {
    expect(failed(full)).toEqual([]);
  });

  it("flags a low-confidence or blank screen as not legible (PHO-01)", () => {
    expect(failed({ ...full, confidence: "low" })).toContain("PHO-01");
    expect(failed({ ...full, rawText: "  " })).toContain("PHO-01");
  });

  it("accepts make or model, flags neither (PHO-02)", () => {
    expect(failed({ ...full, deviceVendor: null, deviceModel: "MMS2" })).toEqual([]);
    expect(failed({ ...full, deviceVendor: null, deviceModel: null })).toEqual(["PHO-02"]);
  });

  it("flags a missing value without inventing a zero (PHO-03), and does not double-flag PHO-10", () => {
    expect(failed({ ...full, extractedValue: null })).toEqual(["PHO-03"]);
  });

  it("flags unknown units (PHO-04) and missing material (PHO-07)", () => {
    expect(failed({ ...full, recordUnit: null, material: "" })).toEqual(["PHO-04", "PHO-07"]);
  });

  it("flags an entered value that differs from the photo (PHO-10)", () => {
    expect(failed({ ...full, enteredValue: "21" })).toEqual(["PHO-10"]);
    expect(failed({ ...full, enteredValue: "18.52" })).toEqual([]);
  });

  it("maps units and brands to stored values, never guessing", () => {
    expect(meterUnitToRecordUnit("%")).toBe("PERCENT_MC");
    expect(meterUnitToRecordUnit("WME")).toBe("WME");
    expect(meterUnitToRecordUnit("RH")).toBe("RH");
    expect(meterUnitToRecordUnit("unknown")).toBeNull();
    expect(meterBrandToVendor("tramex")).toBe("Tramex");
    expect(meterBrandToVendor("unknown")).toBeNull();
  });
});

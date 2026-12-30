import { describe, expect, it } from "vitest";
import {
  asbestosJurisdictionFromSketchCountry,
  buildingContextFromInspectionSlice,
  buildingContextFromSketchReportPrefillApi,
  initialSketchCountryFromPostcode,
  normalizePropertyYearBuilt,
  formatSketchBuildingContextLabel,
} from "../sketch-building-context";

describe("normalizePropertyYearBuilt", () => {
  it("returns undefined for unknown sentinels", () => {
    expect(normalizePropertyYearBuilt(undefined)).toBeUndefined();
    expect(normalizePropertyYearBuilt(null)).toBeUndefined();
    expect(normalizePropertyYearBuilt("")).toBeUndefined();
    expect(normalizePropertyYearBuilt("n/a")).toBeUndefined();
    expect(normalizePropertyYearBuilt(Number.NaN)).toBeUndefined();
  });

  it("accepts finite integers and coerces strings", () => {
    expect(normalizePropertyYearBuilt(2015)).toBe(2015);
    expect(normalizePropertyYearBuilt("1998")).toBe(1998);
    expect(normalizePropertyYearBuilt(1998.9)).toBe(1998);
  });

  it("rejects implausible years", () => {
    expect(normalizePropertyYearBuilt(1799)).toBeUndefined();
    expect(normalizePropertyYearBuilt(3000)).toBeUndefined();
  });
});

describe("formatSketchBuildingContextLabel", () => {
  it("includes year when known", () => {
    expect(formatSketchBuildingContextLabel(1987, "AU")).toContain("Built 1987");
  });

  it("states unknown year conservatively", () => {
    expect(formatSketchBuildingContextLabel(undefined, "NZ")).toContain(
      "not recorded",
    );
  });
});

describe("initialSketchCountryFromPostcode", () => {
  it("defaults to AU when postcode is missing or unmapped", () => {
    expect(initialSketchCountryFromPostcode(undefined)).toBe("AU");
    expect(initialSketchCountryFromPostcode("")).toBe("AU");
  });

  it("detects NZ from a postcode that is NZ-unique (not also AU)", () => {
    expect(initialSketchCountryFromPostcode("0600")).toBe("NZ");
  });

  it("detects AU from typical AU postcodes", () => {
    expect(initialSketchCountryFromPostcode("2000")).toBe("AU");
  });
});

describe("buildingContextFromSketchReportPrefillApi", () => {
  it("maps report form buildingAge to a WHS year", () => {
    expect(
      buildingContextFromSketchReportPrefillApi({
        fields: { buildingAge: 2012, propertyPostcode: "2000" },
        lawJurisdiction: "AU",
      }),
    ).toEqual({ propertyYearBuilt: 2012, country: "AU" });
  });
});

describe("buildingContextFromInspectionSlice", () => {
  it("honours declared property country over postcode overlap", () => {
    expect(
      buildingContextFromInspectionSlice({
        propertyYearBuilt: 1985,
        propertyPostcode: "0600",
        propertyCountry: "AU",
      }),
    ).toEqual({ propertyYearBuilt: 1985, country: "AU" });
  });
});

describe("asbestosJurisdictionFromSketchCountry", () => {
  it("maps sketch country to WHS jurisdiction", () => {
    expect(asbestosJurisdictionFromSketchCountry("NZ")).toBe("NZ");
    expect(asbestosJurisdictionFromSketchCountry("AU")).toBe("AU");
    expect(asbestosJurisdictionFromSketchCountry(undefined)).toBe("AU");
  });
});
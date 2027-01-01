import { InspectionStatus, ReportStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { statusWords } from "../status-words";

describe("statusWords", () => {
  const codes = [
    ...Object.values(InspectionStatus),
    ...Object.values(ReportStatus),
  ];

  it("never shows a stored code, for every job and report status", () => {
    expect(codes).toContain("IN_BILLING");
    for (const code of codes) {
      expect(statusWords(code)).toMatch(/^[A-Z][a-z]+( [a-z]+)*$/);
    }
    expect(statusWords("IN_BILLING")).toBe("In billing");
  });

  it("says so when there is no status", () => {
    expect(statusWords(null)).toBe("Not set");
    expect(statusWords("")).toBe("Not set");
  });
});

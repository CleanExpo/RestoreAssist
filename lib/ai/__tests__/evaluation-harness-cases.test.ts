import { describe, expect, it } from "vitest";
import { loadTestCases } from "../evaluation-harness";

describe("evaluation harness golden cases", () => {
  it("loads more than zero cases from data/content/training", () => {
    const cases = loadTestCases();
    expect(Array.isArray(cases)).toBe(true);
    expect(cases.length).toBeGreaterThan(0);
  });
});

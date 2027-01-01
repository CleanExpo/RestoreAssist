import { describe, expect, it } from "vitest";
import { parseMeterResponse } from "../meter-prompts";

const BASE = {
  brand: "protimeter",
  readingValue: 18.5,
  readingUnit: "WME",
  displayText: "18.5% WME",
  confidence: "high",
};

describe("parseMeterResponse — model field at the parse boundary", () => {
  it("drops a model that is not a string instead of passing it on", () => {
    // Review P1 on PR 2897: a numeric or object model reached the capture UI,
    // where `.trim()` threw and the save screen never opened.
    for (const model of [2100, { name: "Surveymaster" }, ["MMS2"], true, null]) {
      const parsed = parseMeterResponse(JSON.stringify({ ...BASE, model }));
      expect(parsed).not.toBeNull();
      expect(parsed?.model).toBeUndefined();
      expect(parsed?.readingValue).toBe(18.5);
    }
  });

  it("keeps a string model, trimmed, and drops a blank one", () => {
    expect(
      parseMeterResponse(JSON.stringify({ ...BASE, model: "  MMS2 " }))?.model,
    ).toBe("MMS2");
    expect(
      parseMeterResponse(JSON.stringify({ ...BASE, model: "   " }))?.model,
    ).toBeUndefined();
  });
});

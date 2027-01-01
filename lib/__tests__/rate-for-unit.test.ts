/** Work is charged at a rate for what it is counted in, or shown as having none. */
import { describe, expect, it } from "vitest";
import { estimateCosts, hasRateFor } from "../nir-cost-estimation";

describe("the rate for what an item is counted in", () => {
  it.each([
    ["install_air_movers", 2, "day", true],
    ["install_air_movers", 1, "job", true],
    ["install_air_movers", 1, "units", false],
    ["install_air_movers", 1, "kit", false],
    ["install_air_movers", 5, "hours", false],
    ["remove_carpet", 1, "job", true],
    ["remove_carpet", 1, "unit", false],
    ["something_else", 1, "day", false],
  ])("%s, %i %s: %s", (itemType, quantity, unit, expected) => {
    expect(hasRateFor({ itemType, quantity, unit })).toBe(expected);
  });

  it("is a desiccant dehumidifier's own, not a refrigerant one's", async () => {
    const ask = { description: "Dehumidifier", quantity: 1, unit: "day" };
    const estimate = await estimateCosts(
      [{ itemType: "desiccant_dehumidifier", ...ask }, { itemType: "install_dehumidification", ...ask }], null, null, null,
    );
    const [desiccant, refrigerant] = estimate.items;
    expect(desiccant.warning).toBeUndefined();
    expect(desiccant.rate).toBeGreaterThan(refrigerant.rate ?? 0);
  });
});

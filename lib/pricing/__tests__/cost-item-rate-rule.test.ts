import { describe, expect, it } from "vitest";
import {
  MAX_COST_ITEM_RATE,
  parseCostItemRate,
} from "@/lib/pricing/cost-item-rate-rule";

describe("parseCostItemRate (RA-9101)", () => {
  it.each([
    [0, 0],
    [65, 65],
    [12.5, 12.5],
    ["12.5", 12.5],
    [" 7 ", 7],
    [MAX_COST_ITEM_RATE, MAX_COST_ITEM_RATE],
  ])("accepts %j as %j", (input, expected) => {
    expect(parseCostItemRate(input)).toBe(expected);
  });

  it.each([
    -0.01,
    -99,
    MAX_COST_ITEM_RATE + 0.01,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "12abc",
    "",
    "   ",
    null,
    undefined,
    true,
    {},
    [],
  ])("refuses %j", (input) => {
    expect(parseCostItemRate(input)).toBeNull();
  });

  it("returns 0, never -0", () => {
    expect(Object.is(parseCostItemRate(-0), 0)).toBe(true);
    expect(Object.is(parseCostItemRate("-0"), 0)).toBe(true);
  });
});

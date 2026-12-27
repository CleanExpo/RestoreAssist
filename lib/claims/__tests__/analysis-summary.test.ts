import { describe, expect, it } from "vitest";
import { issueGroup } from "../analysis-summary";

describe("issueGroup", () => {
  it.each([
    ["IICRC_COMPLIANCE", "iicrc"], ["IICRC S500", "iicrc"], ["Compliance", "iicrc"],
    ["AUSTRALIAN_STANDARD", "australian"], ["AS/NZS 3000", "australian"], ["NCC", "australian"],
    ["OH_S_POLICY", "ohs"], ["OH&S", "ohs"], ["WHS_REQUIREMENT", "ohs"], ["Working at heights", "ohs"],
    ["SCOPE_OF_WORKS", "scope"], ["Scope of works", "scope"],
    ["BILLING_ITEM", "billing"], ["Billing", "billing"], ["DOCUMENTATION", "docs"],
    ["EQUIPMENT_SPECIFICATION", "other"], ["Insurance compliance", "other"], ["", "other"], [null, "other"],
  ])("files %s under %s", (category, group) => {
    expect(issueGroup(category)).toBe(group);
  });
});

import { describe, expect, it } from "vitest";
import { PILOT_COMMITTED_ROWS, pilotCommittedUsd } from "../committed-cost";

type Reservation = Parameters<typeof pilotCommittedUsd>[0];

const committed = (rows: Partial<Reservation>) =>
  pilotCommittedUsd({
    failedAttemptCostUsd: 0,
    assessmentGenerations: [],
    generationReceipts: [],
    judgeReceipts: [],
    adjusterReceipts: [],
    ...rows,
  });

const receipt = (status: string, costUsd: number, assessmentGenerationId: string | null = null) => ({
  status,
  costUsd,
  authorisedMaxCostUsd: 0.05,
  assessmentGenerationId,
});

describe("pilotCommittedUsd", () => {
  it.each([
    ["SUCCEEDED", 0.02, 0.02],
    ["FAILED", 0.04, 0.04],
    ["OVERAGE", 0.09, 0.09],
    ["NOT_CHARGED", 0, 0],
    ["PENDING", 0.05, 0.05],
    ["UNRESOLVED", 0.01, 0.05],
    ["UNRESOLVED", 0.09, 0.09],
    ["a status added later", 0.01, 0.05],
  ])("counts a %s receipt costing %d as %d", (status, costUsd, total) => {
    expect(committed({ generationReceipts: [receipt(status, costUsd)] })).toBeCloseTo(total, 10);
  });

  it.each(["SUCCEEDED", "FAILED", "OVERAGE"])("counts a saved assessment once when its receipt is %s", (status) => {
    expect(
      committed({
        assessmentGenerations: [{ id: "a", costEstimateUsd: 0.09 }],
        generationReceipts: [receipt(status, 0.09, "a")],
      }),
    ).toBeCloseTo(0.09, 10);
  });

  it.each([
    ["SUCCEEDED", 0.02, 0.02],
    // `failedAttemptCostUsd` has these.
    ["FAILED", 0.04, 0],
    ["OVERAGE", 0.09, 0],
    ["NOT_CHARGED", 0, 0],
    ["PENDING", 0.05, 0.05],
    ["UNRESOLVED", 0.01, 0.05],
    ["UNRESOLVED", 0.09, 0.09],
    ["a status added later", 0.01, 0.05],
  ])("counts a %s judge or adjuster receipt costing %d as %d", (status, costUsd, total) => {
    expect(committed({ judgeReceipts: [receipt(status, costUsd)] })).toBeCloseTo(total, 10);
    expect(committed({ adjusterReceipts: [receipt(status, costUsd)] })).toBeCloseTo(total, 10);
  });

  it.each([
    ["PENDING", 0.02, 0.05],
    ["UNRESOLVED", 0.02, 0.05],
    ["UNRESOLVED", 0.09, 0.09],
  ])("counts a saved assessment and its %s receipt once, at the larger", (status, costEstimateUsd, total) => {
    expect(
      committed({
        assessmentGenerations: [{ id: "a", costEstimateUsd }],
        generationReceipts: [receipt(status, 0.01, "a")],
      }),
    ).toBeCloseTo(total, 10);
  });

  it("counts a saved assessment as well as the hold until they are linked", () => {
    expect(
      committed({
        assessmentGenerations: [{ id: "a", costEstimateUsd: 0.07 }],
        generationReceipts: [receipt("PENDING", 0.05)],
      }),
    ).toBeCloseTo(0.12, 10);
  });

  it("adds every part", () => {
    expect(
      committed({
        failedAttemptCostUsd: 4,
        assessmentGenerations: [{ id: "b", costEstimateUsd: 8 }],
        generationReceipts: [receipt("FAILED", 16)],
        judgeReceipts: [receipt("SUCCEEDED", 1), receipt("PENDING", 32)],
        adjusterReceipts: [receipt("SUCCEEDED", 2), receipt("UNRESOLVED", 64)],
      }),
    ).toBe(127);
  });

  it("is not a number when a stored cost is not one", () => {
    expect(committed({ generationReceipts: [receipt("FAILED", Number.NaN)] })).toBeNaN();
  });

  it("reads every receipt", () => {
    expect(PILOT_COMMITTED_ROWS.generationReceipts).not.toHaveProperty("where");
    expect(PILOT_COMMITTED_ROWS.judgeReceipts).not.toHaveProperty("where");
    expect(PILOT_COMMITTED_ROWS.adjusterReceipts).not.toHaveProperty("where");
  });
});
